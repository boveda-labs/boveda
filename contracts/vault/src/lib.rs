//! Bóveda: a post-quantum savings vault for Stellar.
//!
//! The vault is a contract account owned by one ML-DSA-65 public key
//! (FIPS 204), verified natively by the host since Protocol 30 (CAP-87).
//!
//! Security model:
//! - The owner key can only authorize two things: queueing an action and
//!   cancelling a queued action. `__check_auth` rejects every other context,
//!   so the key can never move funds directly (for example, by authorizing a
//!   token `transfer` on behalf of the vault).
//! - Every action (withdraw, rotate key, change guardian, change delay) waits
//!   `delay` seconds in a queue before anyone can execute it.
//! - An optional guardian (any Stellar address, such as the owner's everyday
//!   wallet) can veto a queued action during the wait. The guardian can never
//!   move funds: if the guardian is compromised, the worst case is a delay,
//!   never a theft.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, token, Address, Bytes, BytesN, Env, Vec,
};

/// Size in bytes of an encoded ML-DSA-65 public key (FIPS 204).
pub const PUBLIC_KEY_LEN: usize = 1952;
/// Size in bytes of an encoded ML-DSA-65 signature (FIPS 204).
pub const SIGNATURE_LEN: usize = 3309;
/// FIPS 204 context string. Signatures made for any other application (or
/// with the empty context) do not verify against this vault.
pub const CONTEXT: &[u8] = b"boveda-vault/v1";

/// Shortest allowed wait: one minute, so testnet demos stay practical.
pub const MIN_DELAY: u64 = 60;
/// Longest allowed wait: 30 days.
pub const MAX_DELAY: u64 = 30 * 24 * 60 * 60;
/// Upper bound on queued actions, to keep the instance entry small.
pub const MAX_PENDING: u32 = 16;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 120 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidDelay = 1,
    InvalidAmount = 2,
    QueueFull = 3,
    NotFound = 4,
    StillLocked = 5,
    NoGuardian = 6,
    UnauthorizedContext = 7,
}

/// Something the owner wants the vault to do, once the wait is over.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Action {
    /// Send `amount` of `token` (a SEP-41 token contract) to `to`.
    Withdraw(Address, Address, i128),
    /// Replace the owner's ML-DSA-65 public key.
    RotateKey(BytesN<PUBLIC_KEY_LEN>),
    /// Set or remove the guardian.
    SetGuardian(Option<Address>),
    /// Change the wait applied to actions queued after this one runs.
    SetDelay(u64),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pending {
    pub id: u32,
    pub action: Action,
    /// Ledger timestamp (seconds) from which the action can be executed.
    pub unlock_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    Guardian,
    Delay,
    NextId,
    Queue,
    Pending(u32),
}

#[contractevent(topics = ["boveda", "queued"])]
pub struct Queued {
    #[topic]
    pub id: u32,
    pub action: Action,
    pub unlock_at: u64,
}

#[contractevent(topics = ["boveda", "executed"])]
pub struct Executed {
    #[topic]
    pub id: u32,
    pub action: Action,
}

#[contractevent(topics = ["boveda", "cancelled"])]
pub struct Cancelled {
    #[topic]
    pub id: u32,
    pub by_guardian: bool,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    /// Creates the vault for an ML-DSA-65 public key, with a wait of `delay`
    /// seconds and an optional guardian.
    pub fn __constructor(
        env: Env,
        owner: BytesN<PUBLIC_KEY_LEN>,
        delay: u64,
        guardian: Option<Address>,
    ) -> Result<(), Error> {
        check_delay(delay)?;
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Delay, &delay);
        s.set(&DataKey::NextId, &0u32);
        s.set(&DataKey::Queue, &Vec::<u32>::new(&env));
        if let Some(g) = guardian {
            s.set(&DataKey::Guardian, &g);
        }
        bump_instance(&env);
        Ok(())
    }

    /// Queues an action. Requires the owner's ML-DSA signature.
    pub fn queue(env: Env, action: Action) -> Result<u32, Error> {
        env.current_contract_address().require_auth();
        match &action {
            Action::Withdraw(_, _, amount) if *amount <= 0 => return Err(Error::InvalidAmount),
            Action::SetDelay(d) => check_delay(*d)?,
            _ => {}
        }

        let s = env.storage().instance();
        let mut queue: Vec<u32> = s.get(&DataKey::Queue).unwrap();
        if queue.len() >= MAX_PENDING {
            return Err(Error::QueueFull);
        }
        let id: u32 = s.get(&DataKey::NextId).unwrap();
        let delay: u64 = s.get(&DataKey::Delay).unwrap();
        let unlock_at = env.ledger().timestamp() + delay;

        let pending = Pending {
            id,
            action: action.clone(),
            unlock_at,
        };
        // A new persistent entry starts with the network's minimum TTL, which
        // is longer than MAX_DELAY, so it outlives its wait without a bump.
        env.storage().persistent().set(&DataKey::Pending(id), &pending);
        queue.push_back(id);
        s.set(&DataKey::Queue, &queue);
        s.set(&DataKey::NextId, &(id + 1));
        bump_instance(&env);

        Queued {
            id,
            action,
            unlock_at,
        }
        .publish(&env);
        Ok(id)
    }

    /// Runs a queued action once its wait is over. Anyone can call it: the
    /// action itself was already authorized when it was queued.
    pub fn execute(env: Env, id: u32) -> Result<(), Error> {
        let pending = load_pending(&env, id)?;
        if env.ledger().timestamp() < pending.unlock_at {
            return Err(Error::StillLocked);
        }
        remove_pending(&env, id);

        let s = env.storage().instance();
        match &pending.action {
            Action::Withdraw(token_id, to, amount) => {
                // The vault is the direct invoker of the token, so the token's
                // `require_auth` on the vault passes without `__check_auth`.
                token::Client::new(&env, token_id).transfer(
                    &env.current_contract_address(),
                    to,
                    amount,
                );
            }
            Action::RotateKey(pk) => s.set(&DataKey::Owner, pk),
            Action::SetGuardian(Some(g)) => s.set(&DataKey::Guardian, g),
            Action::SetGuardian(None) => s.remove(&DataKey::Guardian),
            Action::SetDelay(d) => s.set(&DataKey::Delay, d),
        }
        bump_instance(&env);

        Executed {
            id,
            action: pending.action,
        }
        .publish(&env);
        Ok(())
    }

    /// Cancels a queued action. Requires the owner's ML-DSA signature.
    pub fn cancel(env: Env, id: u32) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        load_pending(&env, id)?;
        remove_pending(&env, id);
        Cancelled {
            id,
            by_guardian: false,
        }
        .publish(&env);
        Ok(())
    }

    /// Cancels a queued action. Requires the guardian's authorization.
    pub fn veto(env: Env, id: u32) -> Result<(), Error> {
        let guardian: Address = env
            .storage()
            .instance()
            .get(&DataKey::Guardian)
            .ok_or(Error::NoGuardian)?;
        guardian.require_auth();
        load_pending(&env, id)?;
        remove_pending(&env, id);
        Cancelled {
            id,
            by_guardian: true,
        }
        .publish(&env);
        Ok(())
    }

    pub fn owner_key(env: Env) -> BytesN<PUBLIC_KEY_LEN> {
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }

    pub fn guardian(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Guardian)
    }

    pub fn delay(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Delay).unwrap()
    }

    /// Every queued action, oldest first.
    pub fn pending(env: Env) -> Vec<Pending> {
        let queue: Vec<u32> = env.storage().instance().get(&DataKey::Queue).unwrap();
        let mut out = Vec::new(&env);
        for id in queue.iter() {
            if let Some(p) = env.storage().persistent().get(&DataKey::Pending(id)) {
                out.push_back(p);
            }
        }
        out
    }
}

#[contractimpl]
impl CustomAccountInterface for Vault {
    type Signature = BytesN<SIGNATURE_LEN>;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Self::Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        // The owner key may only call the vault's own `queue` and `cancel`.
        // Anything else (a token transfer, another contract, a contract
        // deployment) would skip the wait, so it is refused before the
        // signature is even checked.
        let me = env.current_contract_address();
        for ctx in auth_contexts.iter() {
            match ctx {
                Context::Contract(c)
                    if c.contract == me
                        && (c.fn_name == symbol_short!("queue")
                            || c.fn_name == symbol_short!("cancel")) => {}
                _ => return Err(Error::UnauthorizedContext),
            }
        }

        let owner: BytesN<PUBLIC_KEY_LEN> =
            env.storage().instance().get(&DataKey::Owner).unwrap();
        let context = Bytes::from_slice(&env, CONTEXT);
        // Traps with Error(Crypto, InvalidInput) if the signature is invalid.
        env.crypto()
            .ml_dsa_65_verify(&owner, &signature_payload.into(), &signature, &context);
        Ok(())
    }
}

fn check_delay(delay: u64) -> Result<(), Error> {
    if (MIN_DELAY..=MAX_DELAY).contains(&delay) {
        Ok(())
    } else {
        Err(Error::InvalidDelay)
    }
}

/// Extends only the instance entry. `storage().instance().extend_ttl()` would
/// also extend the shared Wasm code entry, making whichever user happens to
/// cross the threshold pay the code's rent for every vault. The code's TTL is
/// kept alive by the operator instead (see docs/operations.md).
fn bump_instance(env: &Env) {
    env.deployer().extend_ttl_for_contract_instance(
        env.current_contract_address(),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}

fn load_pending(env: &Env, id: u32) -> Result<Pending, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Pending(id))
        .ok_or(Error::NotFound)
}

fn remove_pending(env: &Env, id: u32) {
    env.storage().persistent().remove(&DataKey::Pending(id));
    let s = env.storage().instance();
    let queue: Vec<u32> = s.get(&DataKey::Queue).unwrap();
    let mut kept = Vec::new(env);
    for q in queue.iter() {
        if q != id {
            kept.push_back(q);
        }
    }
    s.set(&DataKey::Queue, &kept);
}

#[cfg(test)]
mod test;

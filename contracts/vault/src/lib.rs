//! Bóveda: a post-quantum savings vault for Stellar.
//!
//! The vault is a contract account controlled by two ML-DSA-65 keys
//! (FIPS 204), verified natively by the host since Protocol 30 (CAP-87).
//! Only the SHA-256 of each public key is stored; the full key travels with
//! each signature.
//!
//! Security model:
//! - The owner key can only authorize `queue` and `cancel`. `__check_auth`
//!   rejects every other context, so the key can never move funds directly
//!   (for example, by authorizing a token `transfer` from the vault).
//! - The recovery key, meant to stay offline, can only authorize `recover`:
//!   replace the owner key and empty the queue, at once. It covers both a
//!   lost and a stolen owner key. It cannot queue or move funds itself.
//! - Every action (withdraw, rotate key, change guardian, change delay) waits
//!   `delay` seconds in a queue before anyone can execute it.
//! - An optional guardian (any Stellar address, such as the owner's everyday
//!   wallet) can veto a queued action during the wait, except a change of
//!   guardian. Guardians usually sign with Ed25519, so they must be assumed
//!   breakable: a hostile guardian can block withdrawals only until the owner
//!   replaces it, and can never move funds.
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

const SECONDS_PER_LEDGER: u64 = 5;
const DAY_IN_LEDGERS: u32 = 17_280;
const PENDING_TTL_MARGIN: u32 = 14 * DAY_IN_LEDGERS;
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
    UnknownKey = 8,
    SameKey = 9,
    NotVetoable = 10,
}

/// What an ML-DSA signer of the vault provides to `__check_auth`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSignature {
    pub public_key: BytesN<PUBLIC_KEY_LEN>,
    pub signature: BytesN<SIGNATURE_LEN>,
}

/// Something the owner wants the vault to do, once the wait is over.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Action {
    /// Send `amount` of `token` (a SEP-41 token contract) to `to`.
    Withdraw(Address, Address, i128),
    /// Replace the owner key (SHA-256 of the new ML-DSA-65 public key).
    RotateKey(BytesN<32>),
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
    /// SHA-256 of the owner's public key.
    Owner,
    /// SHA-256 of the recovery public key.
    Recovery,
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

#[contractevent(topics = ["boveda", "recovered"])]
pub struct Recovered {
    pub new_owner: BytesN<32>,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    /// Creates the vault. `owner` and `recovery` are the SHA-256 hashes of two
    /// different ML-DSA-65 public keys; `delay` is the wait in seconds.
    pub fn __constructor(
        env: Env,
        owner: BytesN<32>,
        recovery: BytesN<32>,
        delay: u64,
        guardian: Option<Address>,
    ) -> Result<(), Error> {
        check_delay(delay)?;
        if owner == recovery {
            return Err(Error::SameKey);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Recovery, &recovery);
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
            Action::RotateKey(new) => check_not_recovery(&env, new)?,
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
        // The network's minimum TTL (7 days on testnet) can be shorter than the
        // wait, so keep the entry live for the wait plus a margin to execute.
        let key = DataKey::Pending(id);
        let ttl = (delay / SECONDS_PER_LEDGER) as u32 + PENDING_TTL_MARGIN;
        env.storage().persistent().set(&key, &pending);
        env.storage().persistent().extend_ttl(&key, ttl, ttl);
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

    /// Cancels a queued action. Requires the guardian's authorization. A
    /// change of guardian cannot be vetoed: otherwise a compromised guardian
    /// could keep its seat, and the funds frozen, forever.
    pub fn veto(env: Env, id: u32) -> Result<(), Error> {
        let guardian: Address = env
            .storage()
            .instance()
            .get(&DataKey::Guardian)
            .ok_or(Error::NoGuardian)?;
        guardian.require_auth();
        if let Action::SetGuardian(_) = load_pending(&env, id)?.action {
            return Err(Error::NotVetoable);
        }
        remove_pending(&env, id);
        Cancelled {
            id,
            by_guardian: true,
        }
        .publish(&env);
        Ok(())
    }

    /// Replaces the owner key and drops every queued action, immediately.
    /// Requires the recovery key's ML-DSA signature.
    pub fn recover(env: Env, new_owner: BytesN<32>) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        check_not_recovery(&env, &new_owner)?;
        let s = env.storage().instance();
        let queue: Vec<u32> = s.get(&DataKey::Queue).unwrap();
        for id in queue.iter() {
            env.storage().persistent().remove(&DataKey::Pending(id));
        }
        s.set(&DataKey::Queue, &Vec::<u32>::new(&env));
        s.set(&DataKey::Owner, &new_owner);
        bump_instance(&env);
        Recovered { new_owner }.publish(&env);
        Ok(())
    }

    /// SHA-256 of the owner's public key.
    pub fn owner(env: Env) -> BytesN<32> {
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }

    /// SHA-256 of the recovery public key.
    pub fn recovery(env: Env) -> BytesN<32> {
        env.storage().instance().get(&DataKey::Recovery).unwrap()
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
    type Signature = VaultSignature;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Self::Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let s = env.storage().instance();
        let signer = env
            .crypto()
            .sha256(&signature.public_key.clone().into())
            .to_bytes();
        let is_owner = signer == s.get::<_, BytesN<32>>(&DataKey::Owner).unwrap();
        let is_recovery = signer == s.get::<_, BytesN<32>>(&DataKey::Recovery).unwrap();
        if !is_owner && !is_recovery {
            return Err(Error::UnknownKey);
        }

        // Each key may only call its own functions on this vault. Anything
        // else (a token transfer, another contract, a deployment) would skip
        // the wait, so it is refused before the signature is even checked.
        let me = env.current_contract_address();
        for ctx in auth_contexts.iter() {
            let allowed = match ctx {
                Context::Contract(c) if c.contract == me => {
                    let f = c.fn_name;
                    (is_owner && (f == symbol_short!("queue") || f == symbol_short!("cancel")))
                        || (is_recovery && f == symbol_short!("recover"))
                }
                _ => false,
            };
            if !allowed {
                return Err(Error::UnauthorizedContext);
            }
        }

        // Traps with Error(Crypto, InvalidInput) if the signature is invalid.
        env.crypto().ml_dsa_65_verify(
            &signature.public_key,
            &signature_payload.into(),
            &signature.signature,
            &Bytes::from_slice(&env, CONTEXT),
        );
        Ok(())
    }
}

fn check_not_recovery(env: &Env, owner: &BytesN<32>) -> Result<(), Error> {
    let recovery: BytesN<32> = env.storage().instance().get(&DataKey::Recovery).unwrap();
    if *owner == recovery {
        return Err(Error::SameKey);
    }
    Ok(())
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

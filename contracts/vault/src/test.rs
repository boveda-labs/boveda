extern crate std;

use crate::{Action, Error, Pending, Vault, VaultArgs, VaultClient, VaultSignature, CONTEXT};
use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::{storage::Persistent as _, Address as _, BytesN as _, Events as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, Bytes, BytesN, Env, IntoVal, Symbol, Val,
};

type SdkError = soroban_sdk::Error;

const DELAY: u64 = 3_600;

// Keys come from fixed seeds so the tests are deterministic.
fn keypair(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}

fn key_hash(e: &Env, k: &ExpandedSigningKey<MlDsa65>) -> BytesN<32> {
    let pk: [u8; crate::PUBLIC_KEY_LEN] = k.verifying_key().encode().into();
    e.crypto().sha256(&Bytes::from_slice(e, &pk)).to_bytes()
}

fn recovery_key() -> ExpandedSigningKey<MlDsa65> {
    keypair(200)
}

fn sign(e: &Env, k: &ExpandedSigningKey<MlDsa65>, payload: &BytesN<32>, ctx: &[u8]) -> Val {
    let sig = k
        .sign_deterministic(payload.to_array().as_slice(), ctx)
        .unwrap();
    VaultSignature {
        public_key: BytesN::from_array(e, &k.verifying_key().encode().into()),
        signature: BytesN::from_array(e, &sig.encode().into()),
    }
    .into_val(e)
}

fn create_vault(e: &Env, k: &ExpandedSigningKey<MlDsa65>, guardian: Option<Address>) -> Address {
    e.register(
        Vault,
        VaultArgs::__constructor(
            &key_hash(e, k),
            &key_hash(e, &recovery_key()),
            &DELAY,
            &guardian,
        ),
    )
}

fn call(e: &Env, contract: &Address, fn_name: &str) -> Context {
    Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: Symbol::new(e, fn_name),
        args: vec![e],
    })
}

fn crypto_error() -> SdkError {
    SdkError::from_type_and_code(ScErrorType::Crypto, ScErrorCode::InvalidInput)
}

fn contract_error(err: Error) -> SdkError {
    SdkError::from_contract_error(err as u32)
}

struct Setup {
    env: Env,
    owner: ExpandedSigningKey<MlDsa65>,
    vault: Address,
    guardian: Address,
    token: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let owner = keypair(1);
    let guardian = Address::generate(&env);
    let vault = create_vault(&env, &owner, Some(guardian.clone()));
    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&env, &token).mint(&vault, &1_000);
    Setup {
        env,
        owner,
        vault,
        guardian,
        token,
    }
}

// ---------------------------------------------------------------------------
// __check_auth
// ---------------------------------------------------------------------------

#[test]
fn owner_signature_authorizes_queue_and_cancel() {
    let env = Env::default();
    let owner = keypair(1);
    let vault = create_vault(&env, &owner, None);
    let payload = BytesN::random(&env);

    assert_eq!(
        env.try_invoke_contract_check_auth::<SdkError>(
            &vault,
            &payload,
            sign(&env, &owner, &payload, CONTEXT),
            &vec![
                &env,
                call(&env, &vault, "queue"),
                call(&env, &vault, "cancel")
            ],
        ),
        Ok(())
    );
}

#[test]
fn signature_from_another_key_is_rejected() {
    let env = Env::default();
    let vault = create_vault(&env, &keypair(1), None);
    let payload = BytesN::random(&env);

    assert_eq!(
        env.try_invoke_contract_check_auth::<SdkError>(
            &vault,
            &payload,
            sign(&env, &keypair(2), &payload, CONTEXT),
            &vec![&env, call(&env, &vault, "queue")],
        ),
        Err(Ok(contract_error(Error::UnknownKey)))
    );
}

#[test]
fn signature_over_another_payload_is_rejected() {
    let env = Env::default();
    let owner = keypair(1);
    let vault = create_vault(&env, &owner, None);
    let payload = BytesN::random(&env);
    let other = BytesN::random(&env);

    assert_eq!(
        env.try_invoke_contract_check_auth::<SdkError>(
            &vault,
            &payload,
            sign(&env, &owner, &other, CONTEXT),
            &vec![&env, call(&env, &vault, "queue")],
        ),
        Err(Ok(crypto_error()))
    );
}

#[test]
fn signature_with_another_context_is_rejected() {
    let env = Env::default();
    let owner = keypair(1);
    let vault = create_vault(&env, &owner, None);
    let payload = BytesN::random(&env);

    for ctx in [b"".as_slice(), b"some-other-app/v1".as_slice()] {
        assert_eq!(
            env.try_invoke_contract_check_auth::<SdkError>(
                &vault,
                &payload,
                sign(&env, &owner, &payload, ctx),
                &vec![&env, call(&env, &vault, "queue")],
            ),
            Err(Ok(crypto_error()))
        );
    }
}

#[test]
fn owner_key_cannot_authorize_a_direct_token_transfer() {
    let s = setup();
    let payload = BytesN::random(&s.env);

    // A valid signature is not enough: moving funds directly would skip the
    // wait, so the context itself is refused.
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<SdkError>(
            &s.vault,
            &payload,
            sign(&s.env, &s.owner, &payload, CONTEXT),
            &vec![&s.env, call(&s.env, &s.token, "transfer")],
        ),
        Err(Ok(contract_error(Error::UnauthorizedContext)))
    );
}

#[test]
fn owner_key_cannot_authorize_other_vault_functions() {
    let s = setup();
    let payload = BytesN::random(&s.env);

    for f in ["execute", "veto", "recover"] {
        assert_eq!(
            s.env.try_invoke_contract_check_auth::<SdkError>(
                &s.vault,
                &payload,
                sign(&s.env, &s.owner, &payload, CONTEXT),
                &vec![
                    &s.env,
                    call(&s.env, &s.vault, "queue"),
                    call(&s.env, &s.vault, f)
                ],
            ),
            Err(Ok(contract_error(Error::UnauthorizedContext)))
        );
    }
}

#[test]
fn owner_key_cannot_authorize_calls_on_another_vault() {
    let s = setup();
    let other_vault = create_vault(&s.env, &keypair(9), None);
    let payload = BytesN::random(&s.env);

    assert_eq!(
        s.env.try_invoke_contract_check_auth::<SdkError>(
            &s.vault,
            &payload,
            sign(&s.env, &s.owner, &payload, CONTEXT),
            &vec![&s.env, call(&s.env, &other_vault, "queue")],
        ),
        Err(Ok(contract_error(Error::UnauthorizedContext)))
    );
}

// ---------------------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------------------

#[test]
fn constructor_rejects_delays_out_of_range() {
    let env = Env::default();
    let pk = key_hash(&env, &keypair(1));
    let rk = key_hash(&env, &recovery_key());
    let none: Option<Address> = None;

    for bad in [0u64, crate::MIN_DELAY - 1, crate::MAX_DELAY + 1] {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(Vault, VaultArgs::__constructor(&pk, &rk, &bad, &none));
        }));
        assert!(result.is_err(), "delay {bad} should be rejected");
    }
    let same = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(Vault, VaultArgs::__constructor(&pk, &pk, &DELAY, &none));
    }));
    assert!(same.is_err(), "owner and recovery must differ");
}

#[test]
fn constructor_stores_configuration() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    assert_eq!(client.owner(), key_hash(&s.env, &s.owner));
    assert_eq!(client.recovery(), key_hash(&s.env, &recovery_key()));
    assert_eq!(client.delay(), DELAY);
    assert_eq!(client.guardian(), Some(s.guardian.clone()));
    assert_eq!(client.pending().len(), 0);
}

// ---------------------------------------------------------------------------
// Withdrawals
// ---------------------------------------------------------------------------

#[test]
fn withdrawal_waits_for_the_delay() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let token = TokenClient::new(&s.env, &s.token);
    let to = Address::generate(&s.env);
    s.env.ledger().set_timestamp(1_000);

    let id = client.queue(&Action::Withdraw(s.token.clone(), to.clone(), 400));
    assert_eq!(id, 0);

    // `queue` must be authorized by the vault itself (its ML-DSA key).
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.vault);

    assert_eq!(
        client.pending(),
        vec![
            &s.env,
            Pending {
                id: 0,
                action: Action::Withdraw(s.token.clone(), to.clone(), 400),
                unlock_at: 1_000 + DELAY,
            }
        ]
    );

    s.env.ledger().set_timestamp(1_000 + DELAY - 1);
    assert_eq!(client.try_execute(&id), Err(Ok(Error::StillLocked)));
    assert_eq!(token.balance(&to), 0);

    s.env.ledger().set_timestamp(1_000 + DELAY);
    client.execute(&id);
    assert_eq!(token.balance(&to), 400);
    assert_eq!(token.balance(&s.vault), 600);
    assert_eq!(client.pending().len(), 0);

    // An executed action cannot run twice.
    assert_eq!(client.try_execute(&id), Err(Ok(Error::NotFound)));
}

#[test]
fn execute_needs_no_authorization() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let to = Address::generate(&s.env);
    let id = client.queue(&Action::Withdraw(s.token.clone(), to.clone(), 1));
    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);

    client.execute(&id);
    // Only the token transfer, authorized by the vault as direct invoker.
    let auths = s.env.auths();
    assert!(auths.iter().all(|(addr, _)| *addr != s.guardian));
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&to), 1);
}

#[test]
fn withdrawal_amount_must_be_positive() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let to = Address::generate(&s.env);
    for amount in [0i128, -5] {
        assert_eq!(
            client.try_queue(&Action::Withdraw(s.token.clone(), to.clone(), amount)),
            Err(Ok(Error::InvalidAmount))
        );
    }
}

#[test]
fn queue_is_bounded() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let to = Address::generate(&s.env);
    for _ in 0..crate::MAX_PENDING {
        client.queue(&Action::Withdraw(s.token.clone(), to.clone(), 1));
    }
    assert_eq!(
        client.try_queue(&Action::Withdraw(s.token.clone(), to.clone(), 1)),
        Err(Ok(Error::QueueFull))
    );
}

// ---------------------------------------------------------------------------
// Cancel and veto
// ---------------------------------------------------------------------------

#[test]
fn owner_can_cancel() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let to = Address::generate(&s.env);
    let id = client.queue(&Action::Withdraw(s.token.clone(), to, 10));

    client.cancel(&id);
    assert_eq!(s.env.auths()[0].0, s.vault);
    assert_eq!(client.pending().len(), 0);

    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    assert_eq!(client.try_execute(&id), Err(Ok(Error::NotFound)));
}

#[test]
fn guardian_can_veto_but_only_its_own_auth_counts() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let thief = Address::generate(&s.env);
    let id = client.queue(&Action::Withdraw(s.token.clone(), thief.clone(), 1_000));

    client.veto(&id);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.guardian);

    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    assert_eq!(client.try_execute(&id), Err(Ok(Error::NotFound)));
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&thief), 0);
}

#[test]
fn veto_without_guardian_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let vault = create_vault(&env, &keypair(1), None);
    let client = VaultClient::new(&env, &vault);
    let id = client.queue(&Action::SetDelay(DELAY * 2));
    assert_eq!(client.try_veto(&id), Err(Ok(Error::NoGuardian)));
}

#[test]
fn cancel_unknown_id_fails() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    assert_eq!(client.try_cancel(&42), Err(Ok(Error::NotFound)));
    assert_eq!(client.try_veto(&42), Err(Ok(Error::NotFound)));
}

// ---------------------------------------------------------------------------
// Configuration changes go through the queue too
// ---------------------------------------------------------------------------

#[test]
fn key_rotation_waits_and_then_switches_keys() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let new_owner = keypair(2);
    let id = client.queue(&Action::RotateKey(key_hash(&s.env, &new_owner)));

    // Still the old key until the wait is over.
    assert_eq!(client.try_execute(&id), Err(Ok(Error::StillLocked)));
    assert_eq!(client.owner(), key_hash(&s.env, &s.owner));

    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    client.execute(&id);
    assert_eq!(client.owner(), key_hash(&s.env, &new_owner));

    let payload = BytesN::random(&s.env);
    let ctx = vec![&s.env, call(&s.env, &s.vault, "queue")];
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<SdkError>(
            &s.vault,
            &payload,
            sign(&s.env, &s.owner, &payload, CONTEXT),
            &ctx,
        ),
        Err(Ok(contract_error(Error::UnknownKey)))
    );
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<SdkError>(
            &s.vault,
            &payload,
            sign(&s.env, &new_owner, &payload, CONTEXT),
            &ctx,
        ),
        Ok(())
    );
}

#[test]
fn guardian_changes_wait_for_the_delay() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let new_guardian = Address::generate(&s.env);

    let id = client.queue(&Action::SetGuardian(Some(new_guardian.clone())));
    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    client.execute(&id);
    assert_eq!(client.guardian(), Some(new_guardian));

    let id = client.queue(&Action::SetGuardian(None));
    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    client.execute(&id);
    assert_eq!(client.guardian(), None);
}

#[test]
fn delay_changes_are_validated_and_apply_to_later_actions() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    assert_eq!(
        client.try_queue(&Action::SetDelay(1)),
        Err(Ok(Error::InvalidDelay))
    );

    s.env.ledger().set_timestamp(10_000);
    let id = client.queue(&Action::SetDelay(DELAY * 4));
    // The change itself waits under the current delay.
    assert_eq!(client.pending().get(0).unwrap().unlock_at, 10_000 + DELAY);
    s.env.ledger().set_timestamp(10_000 + DELAY);
    client.execute(&id);
    assert_eq!(client.delay(), DELAY * 4);

    let to = Address::generate(&s.env);
    client.queue(&Action::Withdraw(s.token.clone(), to, 1));
    assert_eq!(
        client.pending().get(0).unwrap().unlock_at,
        10_000 + DELAY + DELAY * 4
    );
}

#[test]
fn events_are_published() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let to = Address::generate(&s.env);
    client.queue(&Action::Withdraw(s.token.clone(), to, 1));
    let events = s.env.events().all().filter_by_contract(&s.vault);
    assert_eq!(events.events().len(), 1);
    let printed = std::format!("{:?}", events);
    assert!(printed.contains("boveda") && printed.contains("queued"));
}

// ---------------------------------------------------------------------------
// Recovery and hostile guardians
// ---------------------------------------------------------------------------

#[test]
fn recovery_key_can_only_authorize_recover() {
    let s = setup();
    let payload = BytesN::random(&s.env);
    let check = |contract: &Address, f: &str| {
        s.env.try_invoke_contract_check_auth::<SdkError>(
            &s.vault,
            &payload,
            sign(&s.env, &recovery_key(), &payload, CONTEXT),
            &vec![&s.env, call(&s.env, contract, f)],
        )
    };
    assert_eq!(check(&s.vault, "recover"), Ok(()));
    for f in ["queue", "cancel", "execute", "veto"] {
        assert_eq!(
            check(&s.vault, f),
            Err(Ok(contract_error(Error::UnauthorizedContext)))
        );
    }
    assert_eq!(
        check(&s.token, "transfer"),
        Err(Ok(contract_error(Error::UnauthorizedContext)))
    );
}

#[test]
fn recover_evicts_a_thief_with_the_owner_key() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let thief = Address::generate(&s.env);
    let theft = client.queue(&Action::Withdraw(s.token.clone(), thief.clone(), 1_000));
    let takeover = client.queue(&Action::RotateKey(key_hash(&s.env, &keypair(66))));

    let new_owner = key_hash(&s.env, &keypair(2));
    client.recover(&new_owner);
    assert_eq!(client.owner(), new_owner);
    assert_eq!(client.pending().len(), 0);

    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    assert_eq!(client.try_execute(&theft), Err(Ok(Error::NotFound)));
    assert_eq!(client.try_execute(&takeover), Err(Ok(Error::NotFound)));
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&thief), 0);

    // The stolen key is now useless.
    let payload = BytesN::random(&s.env);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<SdkError>(
            &s.vault,
            &payload,
            sign(&s.env, &s.owner, &payload, CONTEXT),
            &vec![&s.env, call(&s.env, &s.vault, "queue")],
        ),
        Err(Ok(contract_error(Error::UnknownKey)))
    );
    // Ids are never reused, so an old id cannot point to a new action.
    assert_eq!(client.queue(&Action::SetDelay(DELAY * 2)), takeover + 1);
}

#[test]
fn recovery_key_cannot_become_the_owner() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let recovery = key_hash(&s.env, &recovery_key());
    assert_eq!(client.try_recover(&recovery), Err(Ok(Error::SameKey)));
    assert_eq!(
        client.try_queue(&Action::RotateKey(recovery)),
        Err(Ok(Error::SameKey))
    );
}

#[test]
fn hostile_guardian_cannot_block_its_own_replacement() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let id = client.queue(&Action::SetGuardian(None));
    assert_eq!(client.try_veto(&id), Err(Ok(Error::NotVetoable)));

    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    client.execute(&id);
    assert_eq!(client.guardian(), None);
}

#[test]
fn queued_action_outlives_the_longest_wait() {
    let s = setup();
    let client = VaultClient::new(&s.env, &s.vault);
    let id = client.queue(&Action::SetDelay(crate::MAX_DELAY));
    s.env
        .ledger()
        .set_timestamp(s.env.ledger().timestamp() + DELAY);
    client.execute(&id);

    let id = client.queue(&Action::SetDelay(DELAY));
    let ttl = s.env.as_contract(&s.vault, || {
        s.env
            .storage()
            .persistent()
            .get_ttl(&crate::DataKey::Pending(id))
    });
    assert!(u64::from(ttl) * crate::SECONDS_PER_LEDGER > crate::MAX_DELAY);
}

# Bóveda

[![Tests](https://github.com/boveda-labs/boveda/actions/workflows/test.yml/badge.svg)](https://github.com/boveda-labs/boveda/actions/workflows/test.yml)

**A post-quantum savings vault for Stellar.** [Try it on testnet](https://boveda-labs.github.io/boveda/) · [Leer en español](README.es.md)

Bóveda is a contract account that only moves money with **ML-DSA-65** signatures (NIST FIPS 204), verified natively by Stellar since Protocol 30 ([CAP-87](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0087.md)). Every withdrawal waits in a public queue first, so a stolen key is not a lost vault.

> **Status:** testnet prototype, not audited. Do not use it with real funds.

![Vault dashboard with a withdrawal waiting in the queue](docs/images/dashboard.png)

## Why

A Stellar `G...` address *is* an Ed25519 public key, visible from the day the account is created. A large enough quantum computer could derive the private key from it. No such machine exists today, but savings meant to sit for years are exposed the longest.

Stellar plans post-quantum signers for `G...` accounts in 2027. Bóveda works today, and its rules (wait, veto, recovery) are useful whatever the signature scheme.

## Who can do what

| Role | Signs with | Can | Cannot |
|---|---|---|---|
| **Owner key** | ML-DSA-65 | Queue and cancel actions | Skip the wait |
| **Recovery key** (kept offline) | ML-DSA-65 | Replace the owner key and empty the queue, at once | Queue withdrawals or move funds |
| **Guardian** (optional) | Any Stellar address | Veto queued actions | Move funds, or veto its own replacement |
| **Anyone** | Any account | Execute an action after its wait | Change it |

```
owner key ── queue(Withdraw) ──► waiting (1 min to 30 days) ── execute ──► funds sent
                                    │
                                    ├── owner:    cancel
                                    ├── guardian: veto
                                    └── recovery: recover (new owner key, empty queue)
```

What happens when something goes wrong:

- **Owner key stolen:** the thief can only queue. Cancel or veto, then use the recovery key to lock them out.
- **Owner key lost:** the recovery key sets a new one.
- **Guardian compromised** (it usually signs with Ed25519, so assume it can be): it can block withdrawals until the owner replaces it, and it cannot veto that change.

The limits of this design, including a stolen recovery key, are in [docs/security.md](docs/security.md).

## Run it

Needs Rust with the `wasm32v1-none` target, Stellar CLI 30+ and Node 22+.

```sh
cargo test                # contract tests, with real ML-DSA signatures
stellar contract build

cd web
npm install
npm run dev               # http://localhost:5173
npm run e2e               # full flow against testnet, about 2 minutes
```

The web app creates and funds a throwaway testnet account for network fees, so no wallet is needed.

## Cost on testnet

| Operation | Fee (XLM) |
|---|---|
| Create a vault | 0.46 |
| Queue a withdrawal (ML-DSA) | 0.048 |
| Cancel or recover (ML-DSA) | 0.002 |
| Execute | 0.001 |

An ML-DSA-65 public key is 1952 bytes, so the vault stores only its SHA-256 hash and receives the full key with each signature. That made creating a vault about 5 times cheaper. Details in [docs/costs.md](docs/costs.md).

## Layout

| Path | Contents |
|---|---|
| [`contracts/vault`](contracts/vault/src/lib.rs) | Soroban contract and tests |
| [`web/src/lib/boveda.ts`](web/src/lib/boveda.ts) | TypeScript client: ML-DSA signing of authorization entries, all vault operations |
| [`web/src/main.ts`](web/src/main.ts) | Web app (in Spanish) |
| [`web/scripts/e2e.ts`](web/scripts/e2e.ts) | End-to-end test on testnet |
| [`docs`](docs) | Security model, costs and operations (in Spanish) |

## Next

- Alerts when an action enters the queue
- Fees paid from the user's own wallet
- USDC in the web app (the contract already accepts any SEP-41 token)
- Inheritance: a beneficiary who can claim after a long silence
- External audit, before any mainnet deployment

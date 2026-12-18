import { Networks } from "@stellar/stellar-sdk";

/** Testnet only for now. Mainnet needs an audit first (see docs/security.md). */
export const NETWORK_PASSPHRASE = Networks.TESTNET;
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const EXPLORER_URL = "https://stellar.expert/explorer/testnet";

/** Hash of contracts/vault built with `stellar contract build`, uploaded to testnet. */
export const VAULT_WASM_HASH =
  "3709d3a82b18e4fb201787854b44211138ecddfe2972e68c68410f0c3f2949ca";

/** Must match `CONTEXT` in contracts/vault/src/lib.rs. */
export const SIGNING_CONTEXT = new TextEncoder().encode("boveda-vault/v1");

/** Must match MIN_DELAY / MAX_DELAY in the contract. */
export const MIN_DELAY_SECONDS = 60;
export const MAX_DELAY_SECONDS = 30 * 24 * 60 * 60;

/** How many ledgers an ML-DSA authorization stays valid (about 8 minutes). */
export const AUTH_VALID_LEDGERS = 100;

/**
 * Client for the Bóveda vault contract.
 *
 * Shared by the web app and by scripts/e2e.ts, so it only uses APIs that
 * exist in both the browser and Node.
 */
import { Buffer } from "buffer";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  AUTH_VALID_LEDGERS,
  FRIENDBOT_URL,
  HORIZON_URL,
  NETWORK_PASSPHRASE,
  RPC_URL,
  SIGNING_CONTEXT,
  VAULT_WASM_HASH,
} from "./config";

export const server = new rpc.Server(RPC_URL);

/** Contract id of native XLM on this network (its Stellar Asset Contract). */
export const XLM_CONTRACT = Asset.native().contractId(NETWORK_PASSPHRASE);

export const STROOPS_PER_XLM = 10_000_000n;

// ---------------------------------------------------------------------------
// Post-quantum keys
// ---------------------------------------------------------------------------

export interface PqKey {
  /** 32-byte secret seed. It recreates the whole keypair: back it up. */
  seed: Uint8Array;
  /** 1952-byte ML-DSA-65 public key. */
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  /** SHA-256 of the public key: what the vault stores. */
  keyHash: Uint8Array;
}

export function newSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

export function pqKeyFromSeed(seed: Uint8Array): PqKey {
  if (seed.length !== 32) throw new Error("La semilla debe tener 32 bytes.");
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  return { seed, publicKey, secretKey, keyHash: new Uint8Array(hash(Buffer.from(publicKey))) };
}

export const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export const sameBytes = (a: Uint8Array, b: Uint8Array) => toHex(a) === toHex(b);

/**
 * The seed written as 24 BIP-39 words. The words encode the 32 seed bytes
 * directly (plus a checksum that catches typos); this is not the BIP-39
 * wallet derivation, so other wallets will not derive the same key.
 */
export const seedToWords = (seed: Uint8Array) => entropyToMnemonic(seed, wordlist);

/** Reads a backup: 24 words, or the 64 hex characters of older backups. */
export function parseSeed(text: string): Uint8Array {
  const clean = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^[0-9a-f]{64}$/.test(clean)) return new Uint8Array(Buffer.from(clean, "hex"));
  if (clean.split(" ").length !== 24) throw new Error("El respaldo debe tener 24 palabras.");
  try {
    return new Uint8Array(mnemonicToEntropy(clean, wordlist));
  } catch {
    throw new Error("Alguna palabra del respaldo está mal escrita o fuera de orden.");
  }
}

/** Short, human-checkable form of a key hash. */
export const fingerprint = (keyHash: Uint8Array) =>
  toHex(keyHash.subarray(0, 6)).match(/.{4}/g)!.join("-");

// ---------------------------------------------------------------------------
// Vault actions (mirror of the contract's `Action` enum)
// ---------------------------------------------------------------------------

export type Action =
  | { kind: "Withdraw"; token: string; to: string; amount: bigint }
  | { kind: "RotateKey"; keyHash: Uint8Array }
  | { kind: "SetGuardian"; guardian: string | null }
  | { kind: "SetDelay"; seconds: bigint };

export interface Pending {
  id: number;
  action: Action;
  /** Unix seconds from which the action can be executed. */
  unlockAt: number;
}

function actionToScVal(a: Action): xdr.ScVal {
  const tag = xdr.ScVal.scvSymbol(a.kind);
  switch (a.kind) {
    case "Withdraw":
      return xdr.ScVal.scvVec([
        tag,
        new Address(a.token).toScVal(),
        new Address(a.to).toScVal(),
        nativeToScVal(a.amount, { type: "i128" }),
      ]);
    case "RotateKey":
      return xdr.ScVal.scvVec([tag, xdr.ScVal.scvBytes(Buffer.from(a.keyHash))]);
    case "SetGuardian":
      return xdr.ScVal.scvVec([
        tag,
        a.guardian ? new Address(a.guardian).toScVal() : xdr.ScVal.scvVoid(),
      ]);
    case "SetDelay":
      return xdr.ScVal.scvVec([tag, nativeToScVal(a.seconds, { type: "u64" })]);
  }
}

function actionFromNative(v: unknown[]): Action {
  const [kind, ...rest] = v as [string, ...unknown[]];
  switch (kind) {
    case "Withdraw":
      return {
        kind,
        token: rest[0] as string,
        to: rest[1] as string,
        amount: BigInt(rest[2] as bigint),
      };
    case "RotateKey":
      return { kind, keyHash: new Uint8Array(rest[0] as Uint8Array) };
    case "SetGuardian":
      return { kind, guardian: (rest[0] as string | undefined) ?? null };
    case "SetDelay":
      return { kind, seconds: BigInt(rest[0] as bigint) };
    default:
      throw new Error(`Acción desconocida: ${kind}`);
  }
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export interface TxResult {
  hash: string;
  /** Fee actually charged, in stroops. */
  feeCharged: bigint;
  returnValue?: xdr.ScVal;
}

async function buildTx(source: string, op: xdr.Operation): Promise<Transaction> {
  const account = await server.getAccount(source);
  return new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(120)
    .build();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries calls that fail because the public RPC is busy. */
async function retry<T>(fn: () => Promise<T>, attempts = 6): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const err = e as { code?: number; message?: string };
      const busy = err?.code === -32004 || /queue full|retry later|429|503/i.test(String(err?.message ?? e));
      if (!busy || i >= attempts - 1) throw e;
      await sleep(1000 * 2 ** i);
    }
  }
}

function simulate(tx: Transaction) {
  return retry(() => server.simulateTransaction(tx));
}

async function prepare(tx: Transaction): Promise<Transaction> {
  try {
    return await retry(() => server.prepareTransaction(tx));
  } catch (e) {
    throw new Error(explainSimError(String((e as Error)?.message ?? e)));
  }
}

async function submit(tx: Transaction, payer: Keypair): Promise<TxResult> {
  tx.sign(payer);
  let sent = await retry(() => server.sendTransaction(tx));
  for (let i = 0; sent.status === "TRY_AGAIN_LATER" && i < 5; i++) {
    await sleep(2000 * (i + 1));
    sent = await retry(() => server.sendTransaction(tx));
  }
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new Error(`La red rechazó la transacción: ${sent.errorResult?.result.type ?? "error"}`);
  }
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") {
    throw new Error(`La transacción ${sent.hash} terminó en estado ${done.status}.`);
  }
  return {
    hash: sent.hash,
    feeCharged: BigInt(done.resultXdr.feeCharged),
    returnValue: done.returnValue,
  };
}

/** Simulates, assembles, signs with the fee payer and submits. */
async function send(payer: Keypair, op: xdr.Operation): Promise<TxResult> {
  const tx = await buildTx(payer.publicKey(), op);
  const prepared = await prepare(tx);
  return submit(prepared, payer);
}

/**
 * Signs the vault's authorization entry with ML-DSA-65.
 *
 * The payload is the SHA-256 of the HashIdPreimage that binds the network,
 * a nonce, an expiry ledger and the whole invocation tree; the contract
 * verifies it with `ml_dsa_65_verify` under SIGNING_CONTEXT.
 */
export function signVaultAuth(
  entry: xdr.SorobanAuthorizationEntry,
  vault: string,
  key: PqKey,
  validUntilLedger: number,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeEntry(
    entry,
    async (_preimage, payload) => ({
      // Mirror of the contract's `VaultSignature` struct.
      signatureScVal: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("public_key"),
          val: xdr.ScVal.scvBytes(key.publicKey),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("signature"),
          val: xdr.ScVal.scvBytes(ml_dsa65.sign(payload, key.secretKey, { context: SIGNING_CONTEXT })),
        }),
      ]),
    }),
    validUntilLedger,
    NETWORK_PASSPHRASE,
    vault,
  );
}

/** The address an authorization entry asks a signature from, if any. */
function credentialAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddress") return Address.fromScAddress(c.address.address).toString();
  if (c.type === "sorobanCredentialsAddressV2") return Address.fromScAddress(c.addressV2.address).toString();
  return null;
}

/**
 * Calls a vault function that needs an ML-DSA signature: the owner key for
 * `queue` and `cancel`, the recovery key for `recover`.
 *
 * 1. Simulate in recording mode to learn which auth entry the vault needs.
 * 2. Sign that entry with ML-DSA.
 * 3. Simulate again with the signed entry, so the resources include the
 *    ML-DSA verification inside `__check_auth`.
 * 4. Submit with the second simulation's resources.
 */
async function sendSigned(
  payer: Keypair,
  vault: string,
  fn: "queue" | "cancel" | "recover",
  args: xdr.ScVal[],
  key: PqKey,
): Promise<TxResult> {
  const unsigned = await buildTx(
    payer.publicKey(),
    Operation.invokeContractFunction({ contract: vault, function: fn, args }),
  );
  const sim = await simulate(unsigned);
  if (rpc.Api.isSimulationError(sim)) throw new Error(explainSimError(sim.error));

  const validUntil = sim.latestLedger + AUTH_VALID_LEDGERS;
  const auth = await Promise.all(
    (sim.result?.auth ?? []).map((entry) =>
      credentialAddress(entry) === vault ? signVaultAuth(entry, vault, key, validUntil) : entry,
    ),
  );

  const signedTx = await buildTx(
    payer.publicKey(),
    Operation.invokeContractFunction({ contract: vault, function: fn, args, auth }),
  );
  const prepared = await prepare(signedTx);
  return submit(prepared, payer);
}

function explainSimError(error: string): string {
  const codes: Record<string, string> = {
    "#1": "El tiempo de espera está fuera de rango.",
    "#2": "El monto debe ser mayor que cero.",
    "#3": "La cola de acciones está llena.",
    "#4": "Esa acción no existe o ya se ejecutó.",
    "#5": "Todavía no termina el tiempo de espera.",
    "#6": "Esta bóveda no tiene guardián.",
    "#7": "Esa clave no puede autorizar esta operación.",
    "#8": "Esa clave no pertenece a esta bóveda.",
    "#9": "La clave diaria y la de recuperación deben ser distintas.",
    "#10": "El guardián no puede vetar su propio reemplazo.",
  };
  const match = error.match(/Error\(Contract, (#\d+)\)/);
  if (match && codes[match[1]]) return codes[match[1]];
  if (error.includes("Error(Crypto, InvalidInput)") || error.includes("Error(Auth,")) {
    return "La firma ML-DSA no es válida para esta bóveda.";
  }
  return `La simulación falló: ${error.split("\n")[0]}`;
}

// ---------------------------------------------------------------------------
// Fee payer (testnet)
// ---------------------------------------------------------------------------

export async function fundWithFriendbot(address: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(address)}`);
  if (!res.ok && res.status !== 400) throw new Error("Friendbot no respondió.");
}

export async function accountExists(address: string): Promise<boolean> {
  try {
    await server.getAccount(address);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Vault operations
// ---------------------------------------------------------------------------

export async function deployVault(opts: {
  payer: Keypair;
  owner: PqKey;
  recovery: PqKey;
  delaySeconds: number;
  guardian: string | null;
}): Promise<{ vault: string } & TxResult> {
  const op = Operation.createCustomContract({
    address: new Address(opts.payer.publicKey()),
    wasmHash: Buffer.from(VAULT_WASM_HASH, "hex"),
    salt: Buffer.from(crypto.getRandomValues(new Uint8Array(32))),
    constructorArgs: [
      xdr.ScVal.scvBytes(opts.owner.keyHash),
      xdr.ScVal.scvBytes(opts.recovery.keyHash),
      nativeToScVal(BigInt(opts.delaySeconds), { type: "u64" }),
      opts.guardian ? new Address(opts.guardian).toScVal() : xdr.ScVal.scvVoid(),
    ],
  });
  const res = await send(opts.payer, op);
  if (!res.returnValue) throw new Error("El despliegue no devolvió la dirección de la bóveda.");
  return { ...res, vault: Address.fromScVal(res.returnValue).toString() };
}

/** Sends XLM from the fee payer to the vault, through the XLM token contract. */
export function depositXlm(payer: Keypair, vault: string, stroops: bigint): Promise<TxResult> {
  return send(
    payer,
    Operation.invokeContractFunction({
      contract: XLM_CONTRACT,
      function: "transfer",
      args: [
        new Address(payer.publicKey()).toScVal(),
        new Address(vault).toScVal(),
        nativeToScVal(stroops, { type: "i128" }),
      ],
    }),
  );
}

export async function queueAction(
  payer: Keypair,
  vault: string,
  action: Action,
  key: PqKey,
): Promise<{ id: number } & TxResult> {
  const res = await sendSigned(payer, vault, "queue", [actionToScVal(action)], key);
  return { ...res, id: Number(scValToNative(res.returnValue!)) };
}

export function cancelAction(payer: Keypair, vault: string, id: number, key: PqKey): Promise<TxResult> {
  return sendSigned(payer, vault, "cancel", [nativeToScVal(id, { type: "u32" })], key);
}

/** Replaces the owner key and empties the queue, signed by the recovery key. */
export function recoverVault(
  payer: Keypair,
  vault: string,
  newOwner: PqKey,
  recovery: PqKey,
): Promise<TxResult> {
  return sendSigned(payer, vault, "recover", [xdr.ScVal.scvBytes(newOwner.keyHash)], recovery);
}

/** Runs a queued action after its wait. Needs no vault signature. */
export async function executeAction(payer: Keypair, vault: string, id: number): Promise<TxResult> {
  const op = Operation.invokeContractFunction({
    contract: vault,
    function: "execute",
    args: [nativeToScVal(id, { type: "u32" })],
  });
  const tx = await buildTx(payer.publicKey(), op);
  const sim = await simulate(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(explainSimError(sim.error));
  return submit(rpc.assembleTransaction(tx, sim).build(), payer);
}

/** Guardian veto. Here the guardian is the fee payer, so the source account authorizes it. */
export async function vetoAction(guardian: Keypair, vault: string, id: number): Promise<TxResult> {
  const op = Operation.invokeContractFunction({
    contract: vault,
    function: "veto",
    args: [nativeToScVal(id, { type: "u32" })],
  });
  const tx = await buildTx(guardian.publicKey(), op);
  const sim = await simulate(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(explainSimError(sim.error));
  return submit(rpc.assembleTransaction(tx, sim).build(), guardian);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function read(source: string, contract: string, fn: string, args: xdr.ScVal[] = []): Promise<unknown> {
  const tx = await buildTx(source, Operation.invokeContractFunction({ contract, function: fn, args }));
  const sim = await simulate(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(explainSimError(sim.error));
  return sim.result ? scValToNative(sim.result.retval) : undefined;
}

export interface VaultState {
  vault: string;
  /** SHA-256 of the owner and recovery public keys. */
  owner: Uint8Array;
  recovery: Uint8Array;
  delaySeconds: number;
  guardian: string | null;
  pending: Pending[];
  xlmStroops: bigint;
}

/** `source` is any funded account, used only to simulate. */
export async function readVault(source: string, vault: string): Promise<VaultState> {
  const [owner, recovery, delay, guardian, pending, balance] = await Promise.all([
    read(source, vault, "owner").catch(() => {
      throw new Error("No se pudo leer esa bóveda. Si la creaste con la primera versión de la app, ya no es compatible: crea una nueva.");
    }),
    read(source, vault, "recovery"),
    read(source, vault, "delay"),
    read(source, vault, "guardian"),
    read(source, vault, "pending"),
    read(source, XLM_CONTRACT, "balance", [new Address(vault).toScVal()]),
  ]);
  return {
    vault,
    owner: new Uint8Array(owner as Uint8Array),
    recovery: new Uint8Array(recovery as Uint8Array),
    delaySeconds: Number(delay),
    guardian: (guardian as string | undefined) ?? null,
    pending: (pending as { id: number; action: unknown[]; unlock_at: bigint }[]).map((p) => ({
      id: Number(p.id),
      action: actionFromNative(p.action),
      unlockAt: Number(p.unlock_at),
    })),
    xlmStroops: BigInt(balance as bigint),
  };
}

// ---------------------------------------------------------------------------
// Quantum exposure scanner
// ---------------------------------------------------------------------------

export interface Exposure {
  address: string;
  exists: boolean;
  /** Ed25519 keys that can sign for the account (the G address is one). */
  signers: { key: string; weight: number }[];
  balances: { asset: string; amount: string }[];
  lastActivity?: string;
}

/**
 * A G... address *is* its Ed25519 public key, so every classic account has
 * its public key on the ledger from the day it is created. That is what a
 * large quantum computer running Shor's algorithm would need.
 */
export async function scanAccount(address: string): Promise<Exposure> {
  const res = await fetch(`${HORIZON_URL}/accounts/${address}`);
  if (res.status === 404) return { address, exists: false, signers: [], balances: [] };
  if (!res.ok) throw new Error("No se pudo consultar la cuenta.");
  const a = await res.json();
  return {
    address,
    exists: true,
    signers: (a.signers ?? [])
      .filter((s: { weight: number }) => s.weight > 0)
      .map((s: { key: string; weight: number }) => ({ key: s.key, weight: s.weight })),
    balances: (a.balances ?? []).map((b: { asset_type: string; asset_code?: string; balance: string }) => ({
      asset: b.asset_type === "native" ? "XLM" : b.asset_code ?? b.asset_type,
      amount: b.balance,
    })),
    lastActivity: a.last_modified_time,
  };
}

export function formatXlm(stroops: bigint): string {
  const whole = stroops / STROOPS_PER_XLM;
  const frac = (stroops % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export function parseXlm(text: string): bigint {
  const m = text.trim().match(/^(\d+)(?:[.,](\d{1,7}))?$/);
  if (!m) throw new Error("Monto inválido.");
  return BigInt(m[1]) * STROOPS_PER_XLM + BigInt((m[2] ?? "").padEnd(7, "0"));
}

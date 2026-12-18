/**
 * End-to-end run against Stellar testnet:
 * deploy a vault, deposit, queue a withdrawal signed with ML-DSA-65,
 * check that a wrong key is refused, veto and cancel, wait, execute, and
 * recover the vault from a stolen owner key.
 *
 *   npm run e2e
 */
import { Keypair } from "@stellar/stellar-sdk";
import {
  cancelAction,
  deployVault,
  depositXlm,
  executeAction,
  fingerprint,
  formatXlm,
  fundWithFriendbot,
  newSeed,
  pqKeyFromSeed,
  queueAction,
  readVault,
  recoverVault,
  sameBytes,
  vetoAction,
  XLM_CONTRACT,
  type TxResult,
} from "../src/lib/boveda";
import { EXPLORER_URL } from "../src/lib/config";

const DELAY = 60;
const fees: Record<string, bigint> = {};

function log(step: string, res?: TxResult) {
  if (res) {
    fees[step] = res.feeCharged;
    console.log(`ok  ${step}  fee=${formatXlm(res.feeCharged)} XLM  ${EXPLORER_URL}/tx/${res.hash}`);
  } else {
    console.log(`ok  ${step}`);
  }
}

async function main() {
  const payer = Keypair.random();
  await fundWithFriendbot(payer.publicKey());
  log(`fee payer funded ${payer.publicKey()}`);

  const owner = pqKeyFromSeed(newSeed());
  log(`ML-DSA-65 key ${fingerprint(owner.keyHash)} (${owner.publicKey.length} bytes)`);

  const recovery = pqKeyFromSeed(newSeed());

  const deployed = await deployVault({
    payer,
    owner,
    recovery,
    delaySeconds: DELAY,
    guardian: payer.publicKey(),
  });
  const vault = deployed.vault;
  log(`deploy vault ${vault}`, deployed);

  log("deposit 100 XLM", await depositXlm(payer, vault, 100n * 10_000_000n));

  // A signature from another ML-DSA key must be refused.
  const intruder = pqKeyFromSeed(newSeed());
  try {
    await queueAction(payer, vault, { kind: "Withdraw", token: XLM_CONTRACT, to: payer.publicKey(), amount: 1n }, intruder);
    throw new Error("a foreign ML-DSA key was accepted");
  } catch (e) {
    if ((e as Error).message.includes("was accepted")) throw e;
    log(`foreign key refused: ${(e as Error).message}`);
  }

  const withdrawal = await queueAction(
    payer,
    vault,
    { kind: "Withdraw", token: XLM_CONTRACT, to: payer.publicKey(), amount: 25n * 10_000_000n },
    owner,
  );
  log(`queue withdraw 25 XLM (id ${withdrawal.id})`, withdrawal);

  const thief = Keypair.random().publicKey();
  const suspicious = await queueAction(
    payer,
    vault,
    { kind: "Withdraw", token: XLM_CONTRACT, to: thief, amount: 75n * 10_000_000n },
    owner,
  );
  log(`queue suspicious withdraw (id ${suspicious.id})`, suspicious);
  log("guardian veto", await vetoAction(payer, vault, suspicious.id));

  const delayChange = await queueAction(payer, vault, { kind: "SetDelay", seconds: 3600n }, owner);
  log(`queue delay change (id ${delayChange.id})`, delayChange);
  log("owner cancel (ML-DSA)", await cancelAction(payer, vault, delayChange.id, owner));

  try {
    await executeAction(payer, vault, withdrawal.id);
    throw new Error("executed before the delay");
  } catch (e) {
    if ((e as Error).message.includes("before the delay")) throw e;
    log(`early execute refused: ${(e as Error).message}`);
  }

  let state = await readVault(payer.publicKey(), vault);
  const wait = Math.max(0, state.pending[0].unlockAt - Math.floor(Date.now() / 1000)) + 10;
  console.log(`..  waiting ${wait}s for the delay`);
  await new Promise((r) => setTimeout(r, wait * 1000));

  log("execute withdraw", await executeAction(payer, vault, withdrawal.id));

  state = await readVault(payer.publicKey(), vault);
  if (state.xlmStroops !== 75n * 10_000_000n) throw new Error(`unexpected vault balance ${state.xlmStroops}`);
  if (state.pending.length !== 0) throw new Error("queue should be empty");
  log(`vault balance ${formatXlm(state.xlmStroops)} XLM, queue empty, delay ${state.delaySeconds}s`);

  // The owner key is stolen: the thief queues a withdrawal, recovery evicts it.
  const theft = await queueAction(
    payer,
    vault,
    { kind: "Withdraw", token: XLM_CONTRACT, to: thief, amount: 75n * 10_000_000n },
    owner,
  );
  const newOwner = pqKeyFromSeed(newSeed());
  log("recover with the cold key (ML-DSA)", await recoverVault(payer, vault, newOwner, recovery));
  state = await readVault(payer.publicKey(), vault);
  if (state.pending.length !== 0 || !sameBytes(state.owner, newOwner.keyHash)) throw new Error("recovery failed");
  for (const [label, attempt] of [
    ["stolen key", () => queueAction(payer, vault, { kind: "SetDelay", seconds: 60n }, owner)],
    ["recovery key as owner", () => queueAction(payer, vault, { kind: "SetDelay", seconds: 60n }, recovery)],
    ["wiped theft", () => executeAction(payer, vault, theft.id)],
  ] as const) {
    let accepted = true;
    await attempt().catch((e) => {
      accepted = false;
      log(`${label} refused: ${(e as Error).message}`);
    });
    if (accepted) throw new Error(`${label} was accepted`);
  }

  console.log("\nfees (XLM):");
  for (const [k, v] of Object.entries(fees)) console.log(`  ${formatXlm(v).padStart(10)}  ${k}`);
}

main().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});

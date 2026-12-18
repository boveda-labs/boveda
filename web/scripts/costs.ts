/**
 * Prints the simulated resource fee of deploying a vault, without sending
 * anything. Useful to check what rent and TTL settings cost.
 *
 *   npx tsx scripts/costs.ts
 */
import { Address, BASE_FEE, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { fundWithFriendbot, newSeed, pqKeyFromSeed, server } from "../src/lib/boveda";
import { NETWORK_PASSPHRASE, VAULT_WASM_HASH } from "../src/lib/config";

async function main() {
  const payer = Keypair.random();
  await fundWithFriendbot(payer.publicKey());
  const key = pqKeyFromSeed(newSeed());
  const account = await server.getAccount(payer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(
      Operation.createCustomContract({
        address: new Address(payer.publicKey()),
        wasmHash: Buffer.from(VAULT_WASM_HASH, "hex"),
        salt: Buffer.from(newSeed()),
        constructorArgs: [
          xdr.ScVal.scvBytes(key.publicKey),
          nativeToScVal(60n, { type: "u64" }),
          xdr.ScVal.scvVoid(),
        ],
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  console.log("minResourceFee (stroops):", sim.minResourceFee);
  console.log(JSON.stringify(sim.transactionData.build().toJSON(), null, 1).slice(0, 3000));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

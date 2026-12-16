import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcError, STRK, selector } from "@outis-wallet/agent/core";
import { AGENT_ACCOUNT_CLASS_HASH, sessionHash, type Session } from "@outis-wallet/agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { send } from "../src/commands/act.ts";
import * as store from "../src/store.ts";

// Review 3 (2026-12-08). A transfer whose answer was lost (A, nonce 7) is still unknown to the node
// after ten minutes, so the next run sends a new one in its place with A's nonce (B). The record of A
// is overwritten by B's before B goes out. Where the node then refuses B because nonce 7 is used (A
// went through between the estimate and the submission, or the node's estimate ran on a backend that
// was behind), the CLI clears the record: nothing is left of A, and the error is the plain "reverted".
// The same command run again is sent at the next nonce with no warning, so the bot pays twice.
// A refusal of the replacement at the earlier one's nonce says that nonce was taken: the bot has to be
// told to look, as it is where the account's nonce is seen to have passed A's (settleUnconfirmed).

const CHAIN = 0x534e5f5345504f4c4941n;
const NOW = 1_800_000_000n;
const ACCOUNT = 0xa11cen;
const ONE = 10n ** 18n;
const estimate = {
  l1_gas_consumed: "0x0", l1_gas_price: "0x1",
  l2_gas_consumed: "0x1000", l2_gas_price: "0x10",
  l1_data_gas_consumed: "0x10", l1_data_gas_price: "0x1",
  overall_fee: "0x10010", unit: "FRI",
};

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "outis-review3-replacement-"));
  process.env.OUTIS_AGENT_HOME = home;
});
afterEach(async () => {
  delete process.env.OUTIS_AGENT_HOME;
  await rm(home, { recursive: true, force: true });
});

it("a replacement refused for its nonce doesn't let the next run pay a second time unwarned", async () => {
  const key = await store.ensureKey("sepolia");
  const session: Session = {
    policyVersion: 2,
    expiresAt: NOW + 7n * 86400n,
    allowedMethods: [{ contract: STRK.address, selector: selector("transfer") }],
    allowedMessages: [],
    spendingLimits: [{ token: STRK.address, amount: 10n * ONE, period: 0n }],
    feeLimit: { amount: 10n * ONE, period: 0n },
    metadata: "review3", sessionKey: key.guid, pool: 0n,
  };
  await store.saveAccount("sepolia", ACCOUNT);
  await store.saveSessions("sepolia", [{ account: ACCOUNT, hash: sessionHash(session, CHAIN, ACCOUNT), session, block: 10 }]);
  // A's answer was lost eleven minutes ago, at nonce 7. The node the bot reads knows nothing of it yet.
  await store.saveUnconfirmed("sepolia", { hash: 0xabc1n, account: ACCOUNT, nonce: 7n, at: Date.now() - 11 * 60_000 });

  // The account's nonce as the node says it. A lands while the replacement is on its way to the node.
  let accountNonce = 7n;
  const submitted: bigint[] = [];
  const rpc = {
    classHashAt: async () => AGENT_ACCOUNT_CLASS_HASH,
    receipt: async () => undefined,
    transactionStatus: async () => undefined,
    call: async (_to: bigint, entry: bigint) => (entry === selector("is_session_registered") ? [1n] : entry === selector("balance_of") ? [100n * ONE, 0n] : [0n, 0n, 0n]),
    nonce: async () => accountNonce,
    estimateFee: async () => estimate,
    addInvokeTransaction: async (tx: { nonce: string }) => {
      const nonce = BigInt(tx.nonce);
      if (nonce < accountNonce || nonce === 7n) {
        // A was applied at nonce 7 meanwhile: the node refuses the replacement, as Starknet nodes do (52).
        accountNonce = 8n;
        throw new RpcError(52, "Invalid transaction nonce", "Invalid transaction nonce of contract. Account nonce: 8; got: 7.");
      }
      submitted.push(nonce);
      return 0xabc3n;
    },
    waitForTransaction: async () => ({ transaction_hash: "0xabc3", execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L2", actual_fee: { amount: "0x10", unit: "FRI" } }),
  };
  const ctx = { network: { name: "sepolia" }, rpc, chainId: async () => CHAIN, now: async () => NOW } as never;
  const out = { json: true, result() {}, error() {} } as never;
  const pay = () => send(ctx, out, ["1", "STRK", "0xbeef"]);

  // Run 2: the replacement is refused. Nothing new went out.
  await expect(pay()).rejects.toBeDefined();
  expect(submitted).toHaveLength(0);

  // Run 3: the same command again. A went through at nonce 7, and the bot was never told to look. It
  // must be refused once with sent_unconfirmed, as when the account's nonce is seen to have passed A's.
  await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed" });
  expect(submitted).toHaveLength(0);
});

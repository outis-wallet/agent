import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STRK, selector } from "@outis-wallet/agent/core";
import { AGENT_ACCOUNT_CLASS_HASH, sessionHash, type Session } from "@outis-wallet/agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { send } from "../src/commands/act.ts";
import * as store from "../src/store.ts";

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
  home = await mkdtemp(join(tmpdir(), "outis-review2-unconfirmed-"));
  process.env.OUTIS_AGENT_HOME = home;
});
afterEach(async () => {
  delete process.env.OUTIS_AGENT_HOME;
  await rm(home, { recursive: true, force: true });
});

// Codex's review of 2026-12-08, R2-2, and its test, adapted to the fix. After ten minutes without
// the node knowing a transfer, the CLI took it for lost and sent the next one at whatever nonce the
// node gave, so both could be applied. Silence isn't a refusal. A new transfer now takes the unknown
// one's nonce, so the network applies one of the two at most. Where the account's nonce has moved
// past it, the bot is told once to look before it sends again.
async function setUp(accountNonce: bigint) {
  const key = await store.ensureKey("sepolia");
  const session: Session = {
    policyVersion: 2,
    expiresAt: NOW + 7n * 86400n,
    allowedMethods: [{ contract: STRK.address, selector: selector("transfer") }],
    allowedMessages: [],
    spendingLimits: [{ token: STRK.address, amount: 10n * ONE, period: 0n }],
    feeLimit: { amount: 10n * ONE, period: 0n },
    metadata: "review2", sessionKey: key.guid, pool: 0n,
  };
  await store.saveAccount("sepolia", ACCOUNT);
  await store.saveSessions("sepolia", [{ account: ACCOUNT, hash: sessionHash(session, CHAIN, ACCOUNT), session, block: 10 }]);
  // A prior submission's answer was lost, eleven minutes ago, at nonce 7. The node knows nothing of it.
  await store.saveUnconfirmed("sepolia", { hash: 0xabc1n, account: ACCOUNT, nonce: 7n, at: Date.now() - 11 * 60_000 });
  const submitted: { nonce: string }[] = [];
  const rpc = {
    classHashAt: async () => AGENT_ACCOUNT_CLASS_HASH,
    receipt: async () => undefined,
    transactionStatus: async () => undefined,
    call: async (_to: bigint, entry: bigint) => entry === selector("is_session_registered") ? [1n] : entry === selector("balance_of") ? [100n * ONE, 0n] : [0n, 0n, 0n],
    // What the node says the account's next nonce is. A hostile node may say anything.
    nonce: async () => accountNonce,
    estimateFee: async () => estimate,
    addInvokeTransaction: async (tx: { nonce: string }) => { submitted.push(tx); return 0xabc2n; },
    waitForTransaction: async () => ({ transaction_hash: "0xabc2", execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L2", actual_fee: { amount: "0x10", unit: "FRI" } }),
  };
  const ctx = { network: { name: "sepolia" }, rpc, chainId: async () => CHAIN, now: async () => NOW } as never;
  const out = { json: true, result() {}, error() {} } as never;
  return { submitted, pay: () => send(ctx, out, ["1", "STRK", "0xbeef"]) };
}

it("sends a new transfer in the unknown one's place, with its nonce, so only one of the two can be applied", async () => {
  const { submitted, pay } = await setUp(7n);
  await pay();
  expect(submitted.map((tx) => BigInt(tx.nonce))).toEqual([7n]);
});

it("takes the unknown one's nonce whatever nonce the node gives now", async () => {
  // A node that withheld the first transfer and now says the nonce is lower can't make room for both.
  const { submitted, pay } = await setUp(3n);
  await pay();
  expect(submitted.map((tx) => BigInt(tx.nonce))).toEqual([7n]);
});

it("says so once, and sends nothing, where the account's nonce has passed the unknown transfer's", async () => {
  const { submitted, pay } = await setUp(8n);
  await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed", details: { transaction: "0xabc1" } });
  expect(submitted).toHaveLength(0);
  // Told once, the bot decides: the unknown one can't be applied any more, so a run after that sends.
  expect(await store.loadUnconfirmed("sepolia")).toBeUndefined();
  await pay();
  expect(submitted.map((tx) => BigInt(tx.nonce))).toEqual([8n]);
});

it("still refuses within ten minutes, while the first may only be slow", async () => {
  const { submitted, pay } = await setUp(7n);
  await store.saveUnconfirmed("sepolia", { hash: 0xabc1n, account: ACCOUNT, nonce: 7n, at: Date.now() - 60_000 });
  await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed", message: "Your last transaction may still be on its way" });
  expect(submitted).toHaveLength(0);
  expect(await store.loadUnconfirmed("sepolia")).toMatchObject({ hash: 0xabc1n });
});

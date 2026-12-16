import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcError, SN_MAIN, ETH, STRK, TransactionRevertedError, selector, toHex } from "@outis-wallet/agent/core";
import { parseApproval } from "../src/commands/approval.ts";
import { AGENT_ACCOUNT_CLASS_HASH, approvalTokens, BOUNDED_APPROVAL_CLASS_HASH, sessionHash, type Session } from "@outis-wallet/agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Only a refusal means "not sent". A send's answer can be lost in three places: as the transaction is
// submitted, while its result is waited for, and after its receipt. The answer may be lost as an error
// of the node's own kind: an HTTP 502 or 429 from its gateway, or a body that can't be read, which the
// library hands over as an RpcError. Until 2026-12-08 the CLI took every RpcError for the contract's
// refusal, said "reverted", kept nothing, and the next run built a second payment (found by the
// optimizer of the orap of 2026-12-08; pentest-send-lost-answer.test.ts only lost the answer as a
// plain Error).

const { balance, budget, status } = await import("../src/commands/read.ts");
const { execute, send } = await import("../src/commands/act.ts");
const store = await import("../src/store.ts");

const CHAIN_ID = 0x534e5f5345504f4c4941n;
const NOW = 1_800_000_000n;
const ACCOUNT = 0xa11cen;
const RECIPIENT = 0xbeefn;
const ONE = 10n ** 18n;
const GATEWAY_DOWN = () => new RpcError(502, "RPC endpoint answered HTTP 502", "<html>Bad Gateway</html>", "starknet_addInvokeTransaction");
const UNREADABLE = () => new RpcError(-1, "The RPC endpoint answered with neither a result nor an error", "", "starknet_addInvokeTransaction");

const estimate = {
  l1_gas_consumed: "0x0", l1_gas_price: "0x1",
  l2_gas_consumed: "0x1000", l2_gas_price: "0x10",
  l1_data_gas_consumed: "0x10", l1_data_gas_price: "0x1",
  overall_fee: "0x10010", unit: "FRI",
};
const receipt = { transaction_hash: "0xabc1", execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L2", actual_fee: { amount: "0x10", unit: "FRI" } };

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "outis-cli-lost-"));
  process.env.OUTIS_AGENT_HOME = home;
});
afterEach(async () => {
  delete process.env.OUTIS_AGENT_HOME;
  await rm(home, { recursive: true, force: true });
});

/** A bot with a session that may transfer STRK, and a node whose answers each test changes. */
async function setUp() {
  const key = await store.ensureKey("sepolia");
  const session: Session = {
    policyVersion: 2,
    expiresAt: NOW + 7n * 86400n,
    allowedMethods: [{ contract: STRK.address, selector: selector("transfer") }],
    allowedMessages: [],
    spendingLimits: [{ token: STRK.address, amount: 10n * ONE, period: 0n }],
    feeLimit: { amount: 10n * ONE, period: 0n },
    metadata: "test",
    sessionKey: key.guid,
    pool: 0n,
  };
  await store.saveAccount("sepolia", ACCOUNT);
  await store.saveSessions("sepolia", [{ account: ACCOUNT, hash: sessionHash(session, CHAIN_ID, ACCOUNT), session, block: 10 }]);
  const node = {
    /** Every transaction the node was handed. */
    sent: [] as Record<string, unknown>[],
    /** What submitting throws, after the node was handed the transaction. */
    submitFails: undefined as (() => Error) | undefined,
    /** What waiting for the result throws. */
    waitFails: undefined as (() => Error) | undefined,
    /** What reading the fees spent throws once the receipt is in. */
    readsFailAfterReceipt: undefined as (() => Error) | undefined,
    received: false,
    estimateFails: undefined as string | undefined,
    revoked: new Set<bigint>(),
    unregistered: new Set<bigint>(),
    accountClass: AGENT_ACCOUNT_CLASS_HASH as bigint,
    status: { finality_status: "RECEIVED" } as { finality_status: string } | undefined,
    results: [] as Record<string, unknown>[],
  };
  let nonce = 7n;
  const rpc = {
    blockNumber: async () => 1000,
    classHashAt: async () => node.accountClass,
    async call(_to: bigint, entry: bigint, calldata: bigint[]) {
      if (entry === selector("is_session_registered")) return [node.unregistered.has(calldata[0]!) ? 0n : 1n];
      if (entry === selector("is_session_revoked")) return [node.revoked.has(calldata[0]!) ? 1n : 0n];
      if (entry === selector("allowance")) return [0n, 0n];
      if (entry === selector("balance_of")) return [100n * ONE, 0n];
      if (entry === selector("get_session_fees") && node.received && node.readsFailAfterReceipt) throw node.readsFailAfterReceipt();
      if (entry === selector("get_session_spending") || entry === selector("get_session_fees")) return [0n, 0n, 0n];
      return [0n];
    },
    nonce: async () => nonce++,
    estimateFee: async () => {
      if (node.estimateFails) throw new RpcError(40, "Execution failed", node.estimateFails, "starknet_estimateFee");
      return estimate;
    },
    addInvokeTransaction: async (transaction: Record<string, unknown>) => {
      node.sent.push(transaction);
      if (node.submitFails) throw node.submitFails();
      return BigInt(`0xabc${node.sent.length}`);
    },
    async waitForTransaction() {
      if (node.waitFails) throw node.waitFails();
      node.received = true;
      return receipt;
    },
    receipt: async () => undefined,
    transactionStatus: async () => node.status,
  };
  const ctx = {
    network: { name: "sepolia", rpcUrl: "http://127.0.0.1:9/", keychainUrl: "https://outis.xyz/agent" },
    rpc,
    chainId: async () => CHAIN_ID,
    now: async () => NOW,
  } as never;
  const out = { json: true, result: (value: Record<string, unknown>) => void node.results.push(value), error: () => undefined } as never;
  const pay = () => send(ctx, out, ["1", "STRK", toHex(RECIPIENT)]);
  const extra = async (changes: Partial<Session>) => {
    const known = await store.loadSessions("sepolia");
    const more = { ...session, ...changes, metadata: String(known.length) };
    const hash = sessionHash(more, CHAIN_ID, ACCOUNT);
    await store.saveSessions("sepolia", [...known, { account: ACCOUNT, hash, session: more, block: 10 + known.length }]);
    return hash;
  };
  return { node, pay, ctx, out, extra, original: sessionHash(session, CHAIN_ID, ACCOUNT) };
}

describe("a send whose answer is lost as the node's own kind of error", () => {
  for (const [what, lost] of [["an HTTP 502", GATEWAY_DOWN], ["an answer that can't be read", UNREADABLE]] as const) {
    it(`may have been sent when submitting ends in ${what}: it is kept, and the next run sends nothing`, async () => {
      const { node, pay } = await setUp();
      node.submitFails = lost;
      await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed", message: "The transaction may have been sent, and the answer was lost" });
      expect(await store.loadUnconfirmed("sepolia")).toBeDefined();
      node.submitFails = undefined;
      await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed" });
      expect(node.sent).toHaveLength(1);
    });

    it(`has no result yet when waiting for it ends in ${what}: it stays kept, and the next run sends nothing`, async () => {
      const { node, pay } = await setUp();
      node.waitFails = lost;
      const refusal = await pay().then(() => undefined, (error: { code: string; message: string; details: { transaction: string } }) => error);
      expect(refusal).toMatchObject({ code: "sent_unconfirmed", message: "The transaction was sent, and its result isn't known yet" });
      // Named by the hash the CLI signed, not by the one the node answered with (0xabc1).
      const kept = await store.loadUnconfirmed("sepolia");
      expect(refusal!.details.transaction).toBe(toHex(kept!.hash));
      expect(kept!.hash).not.toBe(0xabc1n);
      node.waitFails = undefined;
      await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed" });
      expect(node.sent).toHaveLength(1);
    });
  }

  // Neon's review of 2026-12-08, F3. These are JSON-RPC errors, and none says the transaction was refused.
  for (const [what, code] of [["an internal error", -32603], ["the node's unexpected error", 63], ["a server error", -32000], ["a duplicate transaction", 59]] as const) {
    it(`may have been sent when submitting ends in ${what}: it is kept, and the next run sends nothing`, async () => {
      const { node, pay } = await setUp();
      node.submitFails = () => new RpcError(code, "It went wrong", undefined, "starknet_addInvokeTransaction");
      await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed" });
      expect(await store.loadUnconfirmed("sepolia")).toBeDefined();
      node.submitFails = undefined;
      await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed" });
      expect(node.sent).toHaveLength(1);
    });
  }

  it("is kept before it goes out, so a run cut short while sending still knows of it", async () => {
    const { node, pay } = await setUp();
    let keptWhileSending: unknown;
    node.submitFails = () => new RpcError(55, "Account validation failed", "session/spending-limit", "starknet_addInvokeTransaction");
    const sending = node.sent.push.bind(node.sent);
    node.sent.push = (...items) => {
      // Read as the node is handed the transaction: synchronously, from what the file held just before.
      keptWhileSending = store.loadUnconfirmed("sepolia");
      return sending(...items);
    };
    await expect(pay()).rejects.toMatchObject({ code: "over_budget" });
    expect(await keptWhileSending).toBeDefined();
    // Refused by the node itself: nothing of it is on its way, and the record goes.
    expect(await store.loadUnconfirmed("sepolia")).toBeUndefined();
  });

  it("was not sent when the node itself refuses it: nothing is kept, and the refusal is said", async () => {
    const { node, pay } = await setUp();
    node.submitFails = () => new RpcError(55, "Account validation failed", "session/spending-limit", "starknet_addInvokeTransaction");
    await expect(pay()).rejects.toMatchObject({ code: "over_budget" });
    expect(await store.loadUnconfirmed("sepolia")).toBeUndefined();
    // Nothing of it is on its way, so the next run sends.
    node.submitFails = undefined;
    await pay();
    expect(node.sent).toHaveLength(2);
  });

  it("has a result when it reverted: nothing is kept, and the next run sends", async () => {
    const { node, pay } = await setUp();
    node.waitFails = () => new TransactionRevertedError({ ...receipt, execution_status: "REVERTED", revert_reason: "session/spending-limit" } as never);
    await expect(pay()).rejects.toMatchObject({ code: "over_budget" });
    expect(await store.loadUnconfirmed("sepolia")).toBeUndefined();
    node.waitFails = undefined;
    await pay();
    expect(node.sent).toHaveLength(2);
  });

  it("went through once its receipt is in, whatever is read after: it is reported as sent, never as reverted", async () => {
    const { node, pay } = await setUp();
    node.readsFailAfterReceipt = GATEWAY_DOWN;
    await pay();
    expect(node.results).toEqual([expect.objectContaining({ feesLeft: null })]);
    expect(node.results[0]!.transaction).not.toBe("0xabc1");
    expect(await store.loadUnconfirmed("sepolia")).toBeUndefined();
  });

  // The pentest of 2026-12-08, CLI F1. Two commands started together both found nothing unconfirmed,
  // and the second went out at the next nonce: one payment made twice.
  it("is one at a time: a second command started while the first is sending is refused, and sends nothing", async () => {
    const { node, pay } = await setUp();
    const [first, second] = await Promise.allSettled([pay(), pay()]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect((first.status === "rejected" ? first.reason : (second as PromiseRejectedResult).reason).code).toBe("busy");
    expect(node.sent).toHaveLength(1);
    // Once the first is done the lock is gone, and the next command sends.
    await pay();
    expect(node.sent).toHaveLength(2);
  });

  it("takes over a lock left by a command that ended without releasing it", async () => {
    const { node, pay } = await setUp();
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(home, "v5", "sepolia"), { recursive: true });
    // A process id that isn't running: the largest a Linux kernel gives out is below this.
    await writeFile(join(home, "v5", "sepolia", "sending.lock"), JSON.stringify({ pid: 4_194_305, at: Date.now() }));
    await pay();
    expect(node.sent).toHaveLength(1);
  });
});

describe("session selection before submission", () => {
  it("prefers the last registration within a block and verifies explicit budget lookups", async () => {
    const { node, pay, ctx, out, extra, original } = await setUp();
    const newest = await extra({});
    const tied = (await store.loadSessions("sepolia")).map((s) => ({ ...s, block: 10 }));
    await store.saveSessions("sepolia", tied);
    expect(store.currentSession(tied, NOW)?.hash).toBe(newest);
    await pay();
    expect(node.results[0]!.session).toBe(toHex(newest));
    await budget(ctx, out);
    expect(node.results[1]).toMatchObject({ session: toHex(newest), registered: true, revoked: false });
    await budget(ctx, out, toHex(original));
    expect(node.results[2]!.session).toBe(toHex(original));
    node.revoked.add(newest);
    await budget(ctx, out);
    expect(node.results[3]!.session).toBe(toHex(original));
    await expect(budget(ctx, out, toHex(newest))).rejects.toThrow(/no longer active/);
    await expect(budget(ctx, out, "0x123")).rejects.toThrow(/No session 0x123/);
    node.unregistered.add(original);
    await expect(budget(ctx, out)).rejects.toMatchObject({ code: "session_expired" });
    await status(ctx, out);
    expect(node.results[4]!.sessions).toContainEqual(expect.objectContaining({
      session: toHex(newest), methods: [{ contract: toHex(STRK.address), selector: toHex(selector("transfer")) }],
    }));
  });

  it("uses pinned mainnet ticket metadata before a grant, for a budget and across live sessions", async () => {
    const { node, ctx, out, extra } = await setUp();
    Object.assign(ctx, { chainId: async () => SN_MAIN });
    const ticket = approvalTokens(SN_MAIN)[0]!;
    const expected = { symbol: "DTICKET", amount: "100", token: toHex(ticket.address) };
    await balance(ctx, out, []);
    expect(node.results[0]!.balances).toContainEqual(expect.objectContaining(expected));
    await balance(ctx, out, ["DTICKET"]);
    expect(node.results[1]!.balances).toMatchObject([expected]);
    const grant = await extra({ spendingLimits: [{ token: ticket.address, amount: ONE, period: 0n }] });
    await budget(ctx, out, toHex(grant));
    expect(node.results[2]!.spending).toMatchObject([{ symbol: "DTICKET", limit: "1" }]);
    const eth = await extra({ spendingLimits: [{ token: ETH.address, amount: ONE, period: 0n }] });
    await extra({});
    await balance(ctx, out, []);
    expect(node.results[3]!.balances).toContainEqual(expect.objectContaining({ symbol: "ETH" }));
    node.revoked.add(eth);
    await balance(ctx, out, []);
    expect(node.results[4]!.balances).not.toContainEqual(expect.objectContaining({ symbol: "ETH" }));
  });

  it("reports the most relevant matching failure when a newer session is unrelated", async () => {
    const { node, pay, extra, original } = await setUp();
    node.revoked.add(original);
    await extra({ expiresAt: NOW + 100n });
    await extra({ allowedMethods: [] });
    await expect(pay()).rejects.toMatchObject({ code: "session_expired" });
    await extra({ spendingLimits: [{ token: STRK.address, amount: 1n, period: 0n }] });
    await extra({ allowedMethods: [], expiresAt: NOW + 100n });
    await expect(pay()).rejects.toMatchObject({ code: "over_budget" });
    expect(node.sent).toHaveLength(0);
  });

  it("skips unrelated, expiring, revoked, replaced and underfunded sessions before sending once", async () => {
    const { node, pay, extra, original } = await setUp();
    await extra({ allowedMethods: [{ contract: 0x123n, selector: selector("play") }] });
    await extra({ expiresAt: NOW + 100n });
    node.revoked.add(await extra({}));
    node.unregistered.add(await extra({}));
    await extra({ spendingLimits: [{ token: STRK.address, amount: 1n, period: 0n }] });
    await extra({ feeLimit: { amount: 1n, period: 0n } });
    await pay();
    expect(node.results[0]!.session).toBe(toHex(original));
    expect(node.sent).toHaveLength(1);
  });
  it("never falls back from pinned sends and aggregates raw multicalls before submission", async () => {
    const {node,ctx,out,extra,original} = await setUp();
    node.accountClass = AGENT_ACCOUNT_CLASS_HASH;
    const hash = await extra({policyVersion: 2, spendingLimits: [{token: STRK.address, amount: 10n, period: 0n}]});
    const pin = (sessionHash: bigint) => ({ ...ctx as import("../src/context.ts").Context, sessionHash });
    const pay = (hash: bigint) => send(pin(hash), out, ["1", "STRK", toHex(RECIPIENT)]);
    await expect(pay(hash)).rejects.toMatchObject({code: "over_budget"});
    await expect(pay(0x999n)).rejects.toMatchObject({code: "no_session"});
    const call = { contract: toHex(STRK.address), entrypoint: "transfer", calldata: ["0x1", "6", "0"] };
    const file = join(home, "batch.json");
    await writeFile(file, JSON.stringify([call,call]));
    await expect(execute(pin(hash), out, [], file)).rejects.toMatchObject({code: "over_budget"});
    expect(node.sent).toHaveLength(0);
    await pay(original);
    expect(node.results[0]!.session).toBe(toHex(original));
  });
  it("does not combine sessions or try another one after a lost answer", async () => {
    const { node, pay, ctx, out, extra } = await setUp();
    await extra({ allowedMethods: [{ contract: 0x123n, selector: selector("play") }] });
    const calls = [{ contract: toHex(STRK.address), entrypoint: "transfer", calldata: ["0x1", "1", "0"] }, { contract: "0x123", entrypoint: "play", calldata: [] }];
    const path = join(home, "calls.json");
    await writeFile(path, JSON.stringify(calls));
    await expect(execute(ctx, out, [], path)).rejects.toMatchObject({ code: "method_not_allowed" });
    expect(node.sent).toHaveLength(0);
    await extra({});
    node.submitFails = GATEWAY_DOWN;
    await expect(pay()).rejects.toMatchObject({ code: "sent_unconfirmed" });
    expect(node.sent).toHaveLength(1);
  });
  it("chooses a live signing session that covers the domain, type and minimum lifetime", async () => {
    const { sign } = await import("../src/commands/sign.ts");
    const { parseMessage } = await import("../src/commands/connect.ts");
    const { node, ctx, out, extra } = await setUp();
    const file = join(home, "message.json");
    await writeFile(file, JSON.stringify({
      types: {
        StarknetDomain: ["name", "version", "chainId", "revision"].map((name) => ({ name, type: "shortstring" })),
        Move: [{ name: "id", type: "felt" }],
      },
      primaryType: "Move", domain: { name: "game", version: "1", chainId: "SN_SEPOLIA", revision: 1 },
      message: { id: "12" },
    }));
    const kind = await parseMessage(file, CHAIN_ID);
    const allowedMessages = [{ domainHash: BigInt(kind.domainHash), typeHash: BigInt(kind.typeHash) }];
    const hash = await extra({ allowedMessages });
    node.revoked.add(await extra({ allowedMessages }));
    await extra({ allowedMessages, expiresAt: NOW + 120n });
    await extra({ allowedMessages: [] });
    await sign(ctx, out, [file], 3600);
    expect(node.results[0]!.session).toBe(toHex(hash));
    expect(node.sent).toHaveLength(0);
  });

  it("reports malformed typed data as a usage error in both commands", async () => {
    const { sign } = await import("../src/commands/sign.ts");
    const { parseMessage } = await import("../src/commands/connect.ts");
    const { ctx, out } = await setUp();
    const file = join(home, "bad-message.json");
    for (const data of [null, { domain: { revision: 1 }, types: null }, { domain: { revision: 0 } }]) {
      await writeFile(file, JSON.stringify(data));
      await expect(parseMessage(file, CHAIN_ID)).rejects.toMatchObject({ code: "usage" });
      await expect(sign(ctx, out, [file], 0)).rejects.toMatchObject({ code: "usage" });
    }
  });

  it("simulates a partial fill below the grant and explains allowance refusals before submitting", async () => {
    const { node, ctx, out, extra } = await setUp();
    node.accountClass = AGENT_ACCOUNT_CLASS_HASH;
    const action = "STRK:0x123:buy:101:0,0xabc,0";
    const { call } = await parseApproval(ctx, action);
    const allowedMethods = [{ contract: call.to, selector: call.selector }];
    const hash = await extra({ allowedMethods, spendingLimits: [{ token: STRK.address, amount: 200n * ONE, period: 0n }] });
    await extra({ policyVersion: 1, allowedMethods, spendingLimits: [{ token: STRK.address, amount: 200n * ONE, period: 60n }] });
    const run = () => execute(ctx, out, [], undefined, [action]);
    await expect(execute(ctx, out, ["0x123", "buy"], undefined, [action])).rejects.toMatchObject({ code: "usage" });
    await expect(execute(ctx, out, [], "calls.json", [action])).rejects.toMatchObject({ code: "usage" });
    for (const [reason, message] of [
      ["session/existing-allowance", "already has an allowance"],
      ["session/bad-allowance", "exact requested allowance"],
      ["session/residual-allowance", "did not clear"],
    ] as const) {
      node.estimateFails = reason;
      await expect(run()).rejects.toThrow(message);
    }
    expect(node.sent).toHaveLength(0);
    node.estimateFails = undefined;
    await run();
    expect(node.sent).toHaveLength(1);
    expect(node.results[0]!.session).toBe(toHex(hash));
  });

  it("rejects a cached ordinary session on the retired class before reading budgets or sending", async () => {
    const { node, ctx, out, pay } = await setUp();
    node.accountClass = 0x06293278dc3f66a666340d3c3ad633003b362c427d1ff2f6221f74d7f61d40b6n;
    await expect(budget(ctx, out)).rejects.toThrow(/supported Outis agent class/);
    await expect(pay()).rejects.toThrow(/supported Outis agent class/);
    expect(node.sent).toHaveLength(0);
  });

  it("requires the current class and a standalone call matching the complete approved payload", async () => {
    const { node, ctx, out, extra } = await setUp();
    const action = "STRK:0x123:buy:1:0,0xabc,0";
    const { call } = await parseApproval(ctx, action);
    const hash = await extra({ allowedMethods: [{ contract: call.to, selector: call.selector }] });
    const run = (args: string[]) => execute(ctx, out, [], undefined, args);
    node.accountClass = 0x06293278dc3f66a666340d3c3ad633003b362c427d1ff2f6221f74d7f61d40b6n;
    await expect(run([action])).rejects.toThrow(/supported Outis agent class/);
    node.accountClass = AGENT_ACCOUNT_CLASS_HASH;
    await expect(run([action, action])).rejects.toMatchObject({ code: "usage" });
    await expect(run([action.replace("abc", "def")])).rejects.toMatchObject({ code: "method_not_allowed" });
    expect(node.sent).toHaveLength(0);
    await run([action]);
    expect(node.sent).toHaveLength(1);
    expect(node.results[0]!.session).toBe(toHex(hash));
  });
});

it("requires a fresh session and a current account even with a cached session", async () => {
  const { ctx, out, node, extra, pay } = await setUp();
  const old = await extra({ policyVersion: 1 });
  await expect(send({ ...ctx, sessionHash: old }, out, ["1", "STRK", toHex(RECIPIENT)])).rejects.toThrow(/fresh approval/);
  node.accountClass = BOUNDED_APPROVAL_CLASS_HASH;
  await expect(pay()).rejects.toThrow(/0.6.1/);
  expect(node.sent).toHaveLength(0);
});

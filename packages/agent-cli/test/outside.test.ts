import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPEN_ACCESS, ANY_CALLER, AGENT_ACCOUNT_CLASS_HASH, sessionHash, type Session } from "@outis-wallet/agent";
import { selector } from "@outis-wallet/agent/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { outside, outsideCaller, outsideNonce, outsideValidFor } from "../src/commands/outside.ts";
import { parseApproval } from "../src/commands/approval.ts";
import * as store from "../src/store.ts";

const CHAIN_ID = 0x534e5f5345504f4c4941n;
const MAINNET = 0x534e5f4d41494en;
const NOW = 1_800_000_000n;
const ACCOUNT = 0xa11cen;
const RELAYER = 0xbeefn;
const GAME = 0x1234n;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "outis-outside-"));
  process.env.OUTIS_AGENT_HOME = home;
});
afterEach(async () => {
  delete process.env.OUTIS_AGENT_HOME;
  await rm(home, { recursive: true, force: true });
});

const ENTRY = `DTICKET:0x75ca042091b8e1418d0510b8d6519a89222ef5f7bbceb0ff760bb3c62c98174:new_game:1:0,0x${ACCOUNT.toString(16)},0`;

async function setup(allowed = true, unused = true, expiresAt = NOW + 3600n, approval = false, open = false) {
  const network = approval ? "mainnet" : "sepolia";
  const chainId = approval ? MAINNET : CHAIN_ID;
  const key = await store.ensureKey(network);
  const scoped = approval ? (await parseApproval({ chainId: async () => MAINNET } as never, ENTRY)).call : undefined;
  const session: Session = {
    policyVersion: 2,
    expiresAt,
    allowedMethods: open ? [OPEN_ACCESS] : allowed ? [scoped ? { contract: scoped.to, selector: scoped.selector } : { contract: GAME, selector: selector("commit_actions") }] : [],
    allowedMessages: [],
    spendingLimits: approval ? [{ token: 0x452810188c4cb3aebd63711a3b445755bc0d6c4f27b923fdd99b1a118858136n,
                                    amount: 100n * 10n ** 18n, period: 0n }] : [],
    // An outside execution is paid by the relayer, so a zero session fee limit is valid.
    feeLimit: { amount: 0n, period: 0n },
    metadata: "test",
    sessionKey: key.guid,
    pool: 0n,
  };
  await store.saveAccount(network, ACCOUNT);
  const hash = sessionHash(session, chainId, ACCOUNT);
  await store.saveSessions(network, [{ account: ACCOUNT, hash, session, block: 10 }]);
  const seen: string[] = [];
  const rpc = {
    classHashAt: async () => AGENT_ACCOUNT_CLASS_HASH,
    async call(_to: bigint, entry: bigint) {
      if (entry === selector("allowance")) return [0n,0n];
      if (entry === selector("get_session_spending")) return [0n,0n,0n];
      if (entry === selector("is_session_registered")) return [1n];
      if (entry === selector("is_session_revoked")) return [0n];
      if (entry === selector("is_valid_outside_execution_nonce")) return [unused ? 1n : 0n];
      throw new Error("unexpected RPC call");
    },
    addInvokeTransaction: async () => { seen.push("sent"); throw new Error("must not submit"); },
  };
  const ctx = { network: { name: network }, rpc, now: async () => NOW, chainId: async () => chainId } as never;
  const results: Record<string, unknown>[] = [];
  const out = { json: true, result: (value: Record<string, unknown>) => { results.push(value); }, error: () => undefined } as never;
  const file = join(home, "calls.json");
  await writeFile(file, JSON.stringify([{ contract: `0x${GAME.toString(16)}`, entrypoint: "commit_actions", calldata: ["0x1", "0x2", "1", "0x3"] }]));
  return { ctx, out, results, file, seen, hash };
}

describe("outside execution", () => {
  it("signs an allowed move with its independent nonce, bound to the relayer, without submitting", async () => {
    const { ctx, out, results, file, seen, hash } = await setup();
    await outside(ctx, out, file, `0x${RELAYER.toString(16)}`, "0xabc", "120");
    const result = results[0]!;
    expect(result).toMatchObject({ account: "0xa11ce", session: `0x${hash.toString(16)}`, caller: "0xbeef", nonce: "0xabc", executeBefore: Number(NOW + 120n) });
    const relay = result.relayCall as { contract: string; entrypoint: string; calldata: string[] };
    expect(relay.contract).toBe("0xa11ce");
    expect(relay.entrypoint).toBe("execute_from_outside_v2");
    expect(relay.calldata.slice(0, 4)).toEqual(["0xbeef", "0xabc", `0x${(NOW - 1n).toString(16)}`, `0x${(NOW + 120n).toString(16)}`]);
    expect(relay.calldata).toContain(`0x${selector("commit_actions").toString(16)}`);
    expect(seen).toEqual([]);
  });

  it("refuses an unapproved method, an expired session and a used nonce", async () => {
    const denied = await setup(false);
    await expect(outside(denied.ctx, denied.out, denied.file, "0xbeef", "0xabc", "120")).rejects.toMatchObject({ code: "method_not_allowed" });
    const expired = await setup(true, true, NOW + 30n);
    await expect(outside(expired.ctx, expired.out, expired.file, "0xbeef", "0xabc", "120")).rejects.toMatchObject({ code: "session_expired" });
    const used = await setup(true, false);
    await expect(outside(used.ctx, used.out, used.file, "0xbeef", "0xabc", "120")).rejects.toMatchObject({ code: "usage" });
    expect(denied.seen).toEqual([]);
    expect(expired.seen).toEqual([]);
    expect(used.seen).toEqual([]);
  });

  it("signs one bounded ticket entry for outside execution without broadcasting", async () => {
    const { ctx, out, results, seen, hash } = await setup(true, true, NOW + 3600n, true);
    await outside(ctx, out, undefined, "0xbeef", "0xabc", "120", ENTRY);
    const result = results[0]!;
    expect(result).toMatchObject({ account: "0xa11ce", session: `0x${hash.toString(16)}`, nonce: "0xabc" });
    const relay = result.relayCall as { calldata: string[] };
    expect(relay.calldata).toContain("0x0");
    expect(relay.calldata).toContain(`0x${(await parseApproval({ chainId: async () => MAINNET } as never, ENTRY)).call.selector.toString(16)}`);
    expect(seen).toEqual([]);
  });

  it("refuses an outside approval combined with ordinary calls", async () => {
    const { ctx, out, file } = await setup(true, true, NOW + 3600n, true);
    await expect(outside(ctx, out, file, "0xbeef", "0xabc", "120", ENTRY)).rejects.toMatchObject({ code: "usage" });
  });

  it("validates the relayer, nonce and validity window", () => {
    expect(() => outsideCaller("0x0")).toThrow();
    expect(() => outsideCaller("0x" + "f".repeat(64))).toThrow();
    expect(() => outsideCaller(`0x${ANY_CALLER.toString(16)}`)).toThrow();
    expect(() => outsideNonce("-1")).toThrow();
    expect(() => outsideNonce("0x0")).toThrow();
    expect(() => outsideValidFor("0")).toThrow();
    expect(() => outsideValidFor("86401")).toThrow();
  });
});

it("never substitutes another session when the pinned one is missing or lacks the method", async () => {
  const {ctx,out,file,results,hash} = await setup();
  const [stored] = await store.loadSessions("sepolia");
  const denied = {...stored!.session, allowedMethods: []};
  const deniedHash = sessionHash(denied, CHAIN_ID, ACCOUNT);
  await store.saveSessions("sepolia", [stored!, {...stored!, session: denied, hash: deniedHash, block: 11}]);
  const run = (sessionHash: bigint) => outside({...ctx as import("../src/context.ts").Context, sessionHash}, out, file, "0xbeef", "123", "90");
  await expect(run(999n)).rejects.toMatchObject({code: "no_session"});
  await expect(run(deniedHash)).rejects.toMatchObject({code: "method_not_allowed"});
  expect(results).toHaveLength(0);
  await run(hash);
  expect(results[0]?.session).toBe(`0x${hash.toString(16)}`);
});

it("binds outside grants to the selected spender and arguments under a pinned Open session", async () => {
  const { ctx, out, file, results, seen, hash } = await setup(true, true, NOW + 3600n, true, true);
  const pinned = { ...ctx as import("../src/context.ts").Context, sessionHash: hash };
  const dynamic = "DTICKET:0x9abc:buy:60:42,7";
  await outside(pinned, out, undefined, "0xbeef", "45", "90", dynamic);
  const call = (await parseApproval(pinned, dynamic)).call;
  expect((results[0]!.relayCall as {calldata: string[]}).calldata).toContain(`0x${call.selector.toString(16)}`);
  await expect(outside(pinned, out, undefined, "0xbeef", "46", "90", "DTICKET:0x9abc:buy:101:42")).rejects.toMatchObject({code: "over_budget"});
  await outside(pinned, out, file, "0xbeef", "47", "90");
  await writeFile(file, JSON.stringify([{ contract: "0xa11ce", entrypoint: "upgrade", calldata: [] }]));
  await expect(outside(pinned, out, file, "0xbeef", "48", "90")).rejects.toMatchObject({code: "method_not_allowed"});
  expect(results).toHaveLength(2);
  expect(results.map(r => r.access)).toEqual(["open", "open"]);
  expect(seen).toEqual([]);
});

it("keeps an expired or restricted pin even when a newer Open session is available", async () => {
  const { ctx, out, file, results, hash } = await setup(false);
  const [stored] = await store.loadSessions("sepolia");
  const entry = (session: Session, block: number) => ({ account: ACCOUNT, hash: sessionHash(session, CHAIN_ID, ACCOUNT), session, block });
  const open = entry({ ...stored!.session, allowedMethods: [OPEN_ACCESS] }, 15);
  const expired = entry({ ...open.session, expiresAt: NOW - 1n }, 11);
  await store.saveSessions("sepolia", [stored!, expired, open]);
  const run = (sessionHash: bigint) => outside({ ...ctx as import("../src/context.ts").Context, sessionHash }, out, file, "0xbeef", "52", "90");
  await expect(run(hash)).rejects.toMatchObject({code: "method_not_allowed"});
  await expect(run(expired.hash)).rejects.toThrow(`0x${expired.hash.toString(16)} has expired`);
  expect(results).toHaveLength(0);
  await run(open.hash);
  expect(results[0]?.access).toBe("open");
  await writeFile(file, JSON.stringify([{contract: "0xabc", entrypoint: "approve"}]));
  await expect(run(open.hash)).rejects.toThrow(/Open access still blocks/);
});

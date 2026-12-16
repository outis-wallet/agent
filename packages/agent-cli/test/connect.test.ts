import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SN_MAIN, selector } from "@outis-wallet/agent/core";
import { parseApproval } from "../src/commands/approval.ts";
import { OPEN_ACCESS, AGENT_ACCOUNT_CLASS_HASH, readAgentRequest, type RegisteredSession, type Session } from "@outis-wallet/agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Connecting a bot to the account the user set up for it (since 0.3.0): a link that asks for nothing,
// which the wallet answers by funding and deploying the account, with no session. A made-up home, a
// node that answers from a table, and the registrations the reader finds given by each test. No network.

const registry = vi.hoisted(() => ({ found: [] as unknown[] }));
vi.mock("@outis-wallet/agent", async (original) => ({
  ...(await original<typeof import("@outis-wallet/agent")>()),
  findRegisteredSessions: async () => registry.found,
}));

const { connect, sync } = await import("../src/commands/connect.ts");
const { send } = await import("../src/commands/act.ts");
const { balance, budget, status } = await import("../src/commands/read.ts");
const store = await import("../src/store.ts");
const { CliError } = await import("../src/output.ts");

const CHAIN_ID = 0x534e5f5345504f4c4941n;
const NOW = 1_800_000_000n;
const ACCOUNT = 0xa11cen;
const OTHER = 0xb0bn;
const ONE = 10n ** 18n;

function setUp(node: { balances?: Map<bigint, bigint>; decimals?: Map<bigint, bigint> } = {}) {
  const classes = new Map<bigint, bigint>();
  const balanceReads: bigint[] = [];
  const rpc = {
    blockNumber: async () => 1000,
    classHashAt: async (address: bigint) => classes.get(address),
    async call(_to: bigint, entry: bigint, calldata: bigint[]) {
      if (entry === selector("decimals") && node.decimals?.has(_to)) return [node.decimals.get(_to)!];
      if (entry === selector("symbol") && node.decimals?.has(_to)) return [0n];
      if (entry === selector("is_session_registered")) return [1n];
      if (entry === selector("is_session_revoked")) return [0n];
      if (entry === selector("balance_of")) {
        balanceReads.push(calldata[0]!);
        return [node.balances?.get(calldata[0]!) ?? 0n, 0n];
      }
      return [0n];
    },
  };
  const ctx = {
    network: { name: "sepolia", rpcUrl: "http://127.0.0.1:9/", keychainUrl: "https://outis.xyz/" },
    rpc,
    chainId: async () => CHAIN_ID,
    now: async () => NOW,
  };
  const results: Record<string, unknown>[] = [];
  const out = { json: true, result: (value: Record<string, unknown>) => void results.push(value), error: () => undefined };
  return { ctx: ctx as never, out: out as never, results, classes, balanceReads };
}

const options = (more: Partial<Parameters<typeof connect>[2]> = {}) => ({ name: "Trader", asks: [], methods: [], messages: [], limits: [], wait: false, timeoutSeconds: 600, ...more });
// A wait that looks once and gives up, where the test expects it not to finish.
const once = (more: Partial<Parameters<typeof connect>[2]> = {}) => options({ wait: true, timeoutSeconds: -1, ...more });

type Refusal = InstanceType<typeof CliError>;
const refusalOf = async (run: Promise<void>): Promise<Refusal> => {
  const refusal = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(CliError);
  return refusal as Refusal;
};

async function registration(account: bigint, block: number, more: Partial<Session> = {}): Promise<RegisteredSession> {
  const key = await store.ensureKey("sepolia");
  const pending = await store.loadRequest("sepolia");
  const session: Session = {
    expiresAt: NOW + 7n * 86400n,
    allowedMethods: [],
    allowedMessages: [],
    spendingLimits: [],
    feeLimit: { amount: ONE, period: 86400n },
    ...(pending?.request?.v === 3 && {policyVersion: 2 as const}),
    metadata: pending?.metadata ?? "test",
    sessionKey: key.guid,
    pool: 0n,
    ...more,
  };
  return { account, session, hash: BigInt(block) * 0x1000n + account, transactionHash: 1n, blockNumber: block };
}

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "outis-cli-connect-"));
  process.env.OUTIS_AGENT_HOME = home;
  registry.found = [];
});
afterEach(async () => {
  delete process.env.OUTIS_AGENT_HOME;
  await rm(home, { recursive: true, force: true });
});

describe("a link that asks for nothing", () => {
  it("finishes once the named account is deployed with the agent class, and keeps the account", async () => {
    const { ctx, out, results, classes } = setUp();
    await connect(ctx, out, options());
    // Not deployed yet: it doesn't finish.
    expect((await refusalOf(connect(ctx, out, once({ account: "0xa11ce" })))).code).toBe("no_session");
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await connect(ctx, out, options({ wait: true, account: "0xa11ce" }));
    expect(results.at(-1)).toMatchObject({ account: "0xa11ce", session: null });
    expect(await store.loadAccount("sepolia")).toBe(ACCOUNT);
    expect(await store.loadRequest("sepolia")).toBeUndefined();
    expect(await store.loadSessions("sepolia")).toEqual([]);
  });

  it.each([0x1234n, 0x06293278dc3f66a666340d3c3ad633003b362c427d1ff2f6221f74d7f61d40b6n])("rejects an unsupported account before binding it or switching to it", async (other) => {
    const { ctx, out, classes } = setUp();
    classes.set(ACCOUNT, other);
    await connect(ctx, out, options());
    expect((await refusalOf(connect(ctx, out, once({ account: "0xa11ce" })))).code).toBe("not_connected");
    await expect(sync(ctx, "0xa11ce")).rejects.toMatchObject({ code: "not_connected" });
    expect(await store.loadAccount("sepolia")).toBeUndefined();
    expect(await store.loadRequest("sepolia")).toBeDefined();
  });

  it("keeps the account only once it finishes: a mistyped address the wait gave up on can be put right", async () => {
    const { ctx, out, results, classes } = setUp();
    await connect(ctx, out, options());
    expect((await refusalOf(connect(ctx, out, once({ account: "0xb0b" })))).code).toBe("no_session");
    expect(await store.loadAccount("sepolia")).toBeUndefined();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await connect(ctx, out, options({ wait: true, account: "0xa11ce" }));
    expect(results.at(-1)).toMatchObject({ account: "0xa11ce", session: null });
  });

  it("without --account, waits and says to ask the user for the address", async () => {
    const { ctx, out, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await connect(ctx, out, options());
    const refusal = await refusalOf(connect(ctx, out, once()));
    expect(refusal.code).toBe("no_session");
    expect(refusal.next).toContain("--account");
  });

  it("refuses a pending legacy approval even if an old registration exists", async () => {
    const { ctx, out } = setUp();
    await connect(ctx, out, options());
    const pending = (await store.loadRequest("sepolia"))!;
    await store.saveRequest("sepolia", { ...pending, request: { ...pending.request!, v: 1 } });
    registry.found = [await registration(ACCOUNT, 1001, {policyVersion: 1})];
    await expect(connect(ctx, out, options({ wait: true, account: "0xa11ce" }))).rejects.toThrow(/Legacy approval/);
    expect(await store.loadSessions("sepolia")).toEqual([]);
  });
});

describe("a link that asks for something", () => {
  it("waits for its session even where the account is deployed already, whatever flags --wait is given", async () => {
    const { ctx, out, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await connect(ctx, out, options({ asks: ["send"] }));
    // --wait repeats none of the first command's flags: what was asked for comes from request.json.
    expect((await refusalOf(connect(ctx, out, once({ name: "", account: "0xa11ce" })))).code).toBe("no_session");
    expect(await store.loadRequest("sepolia")).toBeDefined();
  });

  it("is printed by --wait as it was first made, with its name and what it asks for", async () => {
    const { ctx, out, results } = setUp();
    await connect(ctx, out, options({ asks: ["send"], methods: ["0x123:play:to play"] }));
    const first = results.at(-1)!.link;
    const refusal = await refusalOf(connect(ctx, out, once({ name: "" })));
    expect(refusal.details?.link).toBe(first);
  });

  it("refuses a --wait that asks for something else, and keeps the request already made", async () => {
    const { ctx, out } = setUp();
    await connect(ctx, out, options({ asks: ["send"] }));
    const before = await store.loadRequest("sepolia");
    expect((await refusalOf(connect(ctx, out, once({ asks: ["swap"] })))).code).toBe("usage");
    expect(await store.loadRequest("sepolia")).toEqual(before);
    // The same flags again are the same request: it waits.
    expect((await refusalOf(connect(ctx, out, once({ asks: ["send"] })))).code).toBe("no_session");
  });

  // The pentest of 2026-11-30, CLI F3. It used to wait for a session whatever its link asked for,
  // since the kept request didn't say. The link it prints is built from this command's flags, and a
  // 0.3 wallet registers no session for one that asks for nothing, so that wait never ended.
  it("requires a new link for legacy metadata-only requests", async () => {
    const { ctx, out, results, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.ensureKey("sepolia");
    await store.saveRequest("sepolia", { metadata: "{}", fromBlock: 900 });
    await expect(connect(ctx, out, once({ account: "0xa11ce", asks: ["send"] }))).rejects.toThrow(/Legacy approval/);
    expect(results).toEqual([]);
  });
});

// The limits a bot proposes for its session (since 0.3.0): carried by the link, as the wallet reads
// it, for the user to approve as they are or change.
describe("the limits a bot proposes", () => {
  const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
  const limitsIn = (link: unknown) => readAgentRequest(new URL(String(link)).hash)?.limits;

  it("are carried by the link: what it may spend per token in all, its fee budget and how long it lasts", async () => {
    const { ctx, out, results } = setUp();
    await connect(ctx, out, options({ asks: ["send"], limits: ["10:STRK"], fees: "2", for: "1d" }));
    expect(limitsIn(results.at(-1)!.link)).toEqual({ spending: [{ token: STRK, amount: (10n * ONE).toString() }], fees: (2n * ONE).toString(), days: 1 });
  });

  it("take the wallet's own defaults for what isn't named: 2 STRK in fees, 7 days", async () => {
    const { ctx, out, results } = setUp();
    await connect(ctx, out, options({ asks: ["send"], limits: ["0.5:STRK"] }));
    expect(limitsIn(results.at(-1)!.link)).toEqual({ spending: [{ token: STRK, amount: (ONE / 2n).toString() }], fees: (2n * ONE).toString(), days: 7 });
  });

  it("accepts a lifetime quota for an arbitrary token address without adding default tokens", async () => {
    const token = 0x123456n;
    const { ctx, out, results } = setUp({ decimals: new Map([[token, 6n]]) });
    await connect(ctx, out, options({ methods: ["0x123:play"], limits: [`3:0x${token.toString(16)}`] }));
    expect(limitsIn(results.at(-1)!.link)?.spending).toEqual([{ token: "0x123456", amount: "3000000" }]);
  });

  it("are none where no limit flag is given, so the wallet suggests its own", async () => {
    const { ctx, out, results } = setUp();
    await connect(ctx, out, options({ asks: ["send"] }));
    expect(limitsIn(results.at(-1)!.link)).toBeUndefined();
  });

  it("are refused where they can't be written as the wallet reads them, and nothing is asked", async () => {
    const { ctx, out } = setUp();
    const refused: [string, Partial<Parameters<typeof connect>[2]>][] = [
      ["limits for a link that asks for nothing", { limits: ["10:STRK"] }],
      ["no token", { asks: ["send"], limits: ["10"] }],
      ["no amount", { asks: ["send"], limits: [":STRK"] }],
      ["an amount that isn't one", { asks: ["send"], limits: ["ten:STRK"] }],
      ["a token twice", { asks: ["send"], limits: ["1:STRK", "2:strk"] }],
      ["an unknown token symbol", { asks: ["send"], limits: ["1:UNLISTED"] }],
      ["a length the wallet doesn't offer", { asks: ["send"], limits: ["1:STRK"], for: "1y" }],
      ["a fee budget that isn't an amount", { asks: ["send"], fees: "-1" }],
    ];
    for (const [why, flags] of refused) expect((await refusalOf(connect(ctx, out, options(flags)))).code, why).toBe("usage");
    expect(await store.loadRequest("sepolia")).toBeUndefined();
  });

  // Found by the optimizer of the orap of 2026-12-08. The link was read back as the wallet reads it
  // only after the request had been saved, so flags the wallet refuses replaced the pending request, and
  // every `--wait` after that failed. `--for` was looked up in a plain object, so `constructor` passed.
  it("are refused as usage, and leave the pending request as it was, where the wallet would refuse the link", async () => {
    const { ctx, out } = setUp();
    await connect(ctx, out, options({ asks: ["send"], limits: ["10:STRK"], for: "1d" }));
    const pending = await store.loadRequest("sepolia");
    const refused: [string, Partial<Parameters<typeof connect>[2]>][] = [
      ["a length named after something every object has", { asks: ["send"], limits: ["1:STRK"], for: "constructor" }],
      ["another such length", { asks: ["send"], for: "__proto__" }],
      ["a name the wallet finds too long", { asks: ["send"], name: "n".repeat(201) }],
      ["a method whose name the wallet refuses", { methods: [`0x123:${"m".repeat(65)}`] }],
    ];
    for (const [why, flags] of refused) expect((await refusalOf(connect(ctx, out, options(flags)))).code, why).toBe("usage");
    expect(await store.loadRequest("sepolia")).toEqual(pending);
    // The wait for the request first made still works.
    expect((await refusalOf(connect(ctx, out, once({})))).code).toBe("no_session");
  });

  it("must be the same for --wait as when it asked, or the wait is refused", async () => {
    const { ctx, out } = setUp();
    await connect(ctx, out, options({ asks: ["send"], limits: ["10:STRK"], for: "1d" }));
    expect((await refusalOf(connect(ctx, out, once({ asks: ["send"], limits: ["20:STRK"], for: "1d" })))).code).toBe("usage");
    expect((await refusalOf(connect(ctx, out, once({ asks: ["send"], limits: ["10:STRK"], for: "1d" })))).code).toBe("no_session");
    // With no flags, it waits for the request as it was made.
    expect((await refusalOf(connect(ctx, out, once({})))).code).toBe("no_session");
  });
});

// Since 0.3.1 (user, 2026-12-08): a bot's link is long, and some harnesses cut it or filter its
// characters. Outis's short-link service gives a short one that opens it for thirty minutes. The full
// link is always printed, and a short link that doesn't lead to it is never shown.
describe("the short link", () => {
  const SHORT = `https://outis.xyz/s/${"ab".repeat(16)}`;
  const withService = (ctx: unknown) => ({ ...(ctx as object), network: { name: "sepolia", rpcUrl: "http://127.0.0.1:9/", keychainUrl: "https://outis.xyz/agent", shortenerUrl: "https://outis.xyz/api/shorten" } }) as never;
  /** The service: what it answers when asked for a short link, and where that link then leads (the link it was given, unless said). */
  function service(made: () => Response, leadsTo?: string) {
    const asked: { url: string; body?: string }[] = [];
    let given = "";
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      asked.push({ url, body: init?.body as string | undefined });
      if (init?.method === "POST") {
        given = (JSON.parse(init.body as string) as { url: string }).url;
        return made();
      }
      return new Response(null, { status: 302, headers: { Location: leadsTo ?? given } });
    });
    return asked;
  }
  const created = (url: string) => () => Response.json({ url, expiresIn: 1800 }, { status: 201 });
  afterEach(() => vi.unstubAllGlobals());

  it("is given beside the full link, with how long it lasts, where the service makes one that leads to it", async () => {
    const { ctx, out, results } = setUp();
    const asked = service(created(SHORT));
    await connect(withService(ctx), out, options({ asks: ["send"] }));
    const result = results.at(-1)!;
    expect(result).toMatchObject({ shortLink: SHORT, shortLinkExpiresIn: 1800 });
    // The service was handed the very link the CLI prints, and the short link was opened once to see where it leads.
    expect(asked.map((each) => each.url)).toEqual(["https://outis.xyz/api/shorten", SHORT]);
    expect(JSON.parse(asked[0]!.body!)).toEqual({ url: result.link });
    expect(readAgentRequest(new URL(String(result.link)).hash)?.asks).toEqual(["send"]);
  });

  it("is left out, and the full link still given, where the service fails or answers anything but its own link to that link", async () => {
    const answers: [string, () => Response, string?][] = [
      ["the service is down", () => { throw new Error("fetch failed"); }],
      ["it is over its limit", () => Response.json({ error: "rate_limited" }, { status: 429 })],
      ["its link is on another site", created(`https://outis.xyz.example/s/${"ab".repeat(16)}`)],
      ["its link isn't a short link", created("https://outis.xyz/agent")],
      ["its link has more to it", created(`${SHORT}?next=https://example.com`)],
      ["its link leads to another link", created(SHORT), "https://outis.xyz/agent#agent=other"],
    ];
    for (const [why, made, leadsTo] of answers) {
      const { ctx, out, results } = setUp();
      service(made, leadsTo);
      await connect(withService(ctx), out, options({ asks: ["send"] }));
      expect(results.at(-1), why).toMatchObject({ shortLink: null, shortLinkExpiresIn: null });
      expect(String(results.at(-1)!.link), why).toContain("#agent=");
    }
  });

  it("is not asked for where the network has no service", async () => {
    const { ctx, out, results } = setUp();
    const asked = service(created(SHORT));
    await connect(ctx, out, options({ asks: ["send"] }));
    expect(asked).toEqual([]);
    expect(results.at(-1)).toMatchObject({ shortLink: null });
  });
});

describe("the account, once known", () => {
  it("stays: another --account is refused, and nothing is changed", async () => {
    const { ctx, out, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveAccount("sepolia", ACCOUNT);
    await connect(ctx, out, options());
    const before = await readFile(join(home, "v5", "sepolia", "request.json"), "utf8");
    const refusal = await refusalOf(connect(ctx, out, once({ account: "0xb0b" })));
    expect(refusal.code).toBe("account_changed");
    expect(refusal.next).toContain("outis sync --account 0xb0b");
    expect(await store.loadAccount("sepolia")).toBe(ACCOUNT);
    expect(await readFile(join(home, "v5", "sepolia", "request.json"), "utf8")).toBe(before);
  });

  it("filters what sync finds: a session for the key on a stranger's account is ignored", async () => {
    const { ctx, out, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveAccount("sepolia", ACCOUNT);
    await connect(ctx, out, options({ asks: ["send"] }));
    registry.found = [await registration(OTHER, 1001), await registration(ACCOUNT, 1002, {policyVersion: 1})];
    expect(await sync(ctx)).toEqual([]);
    expect(await store.loadSessions("sepolia")).toEqual([]);
    registry.found = [await registration(OTHER, 1001), await registration(ACCOUNT, 1002)];
    expect((await sync(ctx)).map((s) => s.account)).toEqual([ACCOUNT]);
    expect((await store.loadSessions("sepolia")).map((s) => s.account)).toEqual([ACCOUNT]);
  });

  it("changes with sync --account, on the user's word, which drops sessions kept on the old one", async () => {
    const { ctx, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveAccount("sepolia", ACCOUNT);
    await store.saveSessions("sepolia", [{ ...(await registration(ACCOUNT, 1001)), block: 1001 }]);
    classes.set(OTHER, AGENT_ACCOUNT_CLASS_HASH);
    expect(await sync(ctx, "0xb0b")).toEqual([]);
    expect(await store.loadAccount("sepolia")).toBe(OTHER);
    expect(await store.loadSessions("sepolia")).toEqual([]);
  });

  it("is kept from the sessions sync finds where none was named", async () => {
    const { ctx, out } = setUp();
    await connect(ctx, out, options({ asks: ["send"] }));
    registry.found = [await registration(ACCOUNT, 1001)];
    await sync(ctx);
    expect(await store.loadAccount("sepolia")).toBe(ACCOUNT);
  });
});

describe("with an account and no session", () => {
  it("reads what the account holds, and status names it", async () => {
    const { ctx, out, results, balanceReads, classes } = setUp({ balances: new Map([[ACCOUNT, 9n * ONE]]) });
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveAccount("sepolia", ACCOUNT);
    await balance(ctx, out, []);
    expect(balanceReads).toEqual([ACCOUNT]);
    expect(results.at(-1)).toMatchObject({ account: "0xa11ce", balances: [{ symbol: "STRK", amount: "9" }] });
    await status(ctx, out);
    expect(results.at(-1)).toMatchObject({ account: "0xa11ce", sessions: [] });
  });

  it("refuses to read a budget or to send, and says to ask for permissions with a link", async () => {
    const { ctx, out, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveAccount("sepolia", ACCOUNT);
    for (const refused of [budget(ctx, out), send(ctx, out, ["1", "STRK", "0x123"])]) {
      const refusal = await refusalOf(refused);
      expect(refusal.code).toBe("no_session");
      expect(refusal.message).toBe("No permissions yet");
      expect(refusal.next).toContain("outis connect");
    }
  });

  it("reads the account of a session that has ended, for a bot set up before 0.3.0", async () => {
    const { ctx, out, balanceReads, classes } = setUp();
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveSessions("sepolia", [{ ...(await registration(ACCOUNT, 1001, { expiresAt: NOW - 1n })), block: 1001 }]);
    await balance(ctx, out, []);
    expect(balanceReads).toEqual([ACCOUNT]);
  });

  it("says it isn't connected where neither an account nor a session is kept", async () => {
    const { ctx, out } = setUp();
    expect((await refusalOf(balance(ctx, out, []))).code).toBe("not_connected");
  });
});

// One account for everything a bot does (the review of 2026-11-29, Codex's F2 and the optimizer's note).
// A bot set up before 0.3.0 has sessions and no account.json: its account is the one its sessions are on.
describe("a bot's account is the one its sessions are on, for reading and for spending alike", () => {
  it("refuses another --account for a bot set up before 0.3.0, and pins nothing", async () => {
    const { ctx, out, classes } = setUp();
    classes.set(OTHER, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveSessions("sepolia", [{ ...(await registration(OTHER, 1001)), block: 1001 }]);
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await connect(ctx, out, options());
    const refusal = await refusalOf(connect(ctx, out, once({ account: "0xa11ce" })));
    expect(refusal.code).toBe("account_changed");
    expect(refusal.next).toContain("outis sync --account 0xa11ce");
    expect(await store.loadAccount("sepolia")).toBeUndefined();
    // The account remains readable, but acting needs new consent.
    const { requireAccount, requireSession } = await import("../src/context.ts");
    expect(await requireAccount(ctx)).toBe(OTHER);
    await expect(requireSession(ctx)).rejects.toThrow(/fresh approval/);
  });

  it("never spends in a session kept on another account than the one it reads", async () => {
    const { ctx, out, classes } = setUp();
    // Left by an earlier build, or by hand: the account kept is one, and a session is kept on another.
    classes.set(OTHER, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveSessions("sepolia", [{ ...(await registration(OTHER, 1001)), block: 1001 }]);
    classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
    await store.saveAccount("sepolia", ACCOUNT);
    const { requireAccount, requireSession } = await import("../src/context.ts");
    expect(await requireAccount(ctx)).toBe(ACCOUNT);
    await expect(requireSession(ctx)).rejects.toMatchObject({ code: "no_session" });
    for (const refused of [budget(ctx, out), send(ctx, out, ["1", "STRK", "0x123"])]) expect((await refusalOf(refused)).code).toBe("no_session");
  });

  it("says it isn't connected, not that it lacks permissions, where it has no account at all", async () => {
    const { ctx, out } = setUp();
    for (const refused of [budget(ctx, out), send(ctx, out, ["1", "STRK", "0x123"])]) expect((await refusalOf(refused)).code).toBe("not_connected");
  });
});

describe("exact approval requests", () => {
  const action = "STRK:0x123:buy:1:0,0xabc,u256:2";
  it("accepts a token by address with an exact budget and contract decimals", async () => {
    const address = 0x123456n;
    const { ctx, out, results } = setUp({ decimals: new Map([[address, 18n]]) });
    const action = `0x${address.toString(16)}:0x123:buy:4.7:1,0xabc`;
    await connect(ctx, out, options({ approvals: [action], limits: [`4.7:0x${address.toString(16)}`] }));
    const asked = readAgentRequest(new URL(String(results[0]!.link)).hash)!;
    expect(asked.approvals![0]).toMatchObject({ token: "0x123456", amount: "4700000000000000000" });
    await expect(connect(ctx, out, options({ approvals: [action], limits: [`4.6:0x${address.toString(16)}`] })))
      .rejects.toMatchObject({ code: "usage" });
  });
  it("uses the same arguments and units at review and execution, and waits for a session", async () => {
    const { ctx, out, results } = setUp();
    await connect(ctx, out, options({ approvals: [action], limits: ["1:STRK"] }));
    const asked = readAgentRequest(new URL(String(results[0]!.link)).hash)!;
    expect(asked.v).toBe(3);
    expect(asked.approvals).toEqual([(await parseApproval(ctx, action)).policy]);
    expect(asked.approvals![0]!.calldata).toEqual(["0x0", "0xabc", "0x2", "0x0"]);
    expect(asked.methods).toEqual([]);
    expect((await refusalOf(connect(ctx, out, once({ approvals: [action + "0"], limits: ["1:STRK"] })))).code).toBe("usage");
  });
  it("requires the proposed limit and refuses a raw method for the same action", async () => {
    const { ctx, out } = setUp();
    for (const more of [{}, { limits: ["0.5:STRK"] }, { limits: ["1:STRK"], methods: ["0x123:buy"] }]) {
      await expect(connect(ctx, out, options({ approvals: [action], ...more }))).rejects.toMatchObject({ code: "usage" });
    }
  });
  it("allows the mainnet ticket only for its bounded call", async () => {
    const { ctx, out, results } = setUp();
    const main = Object.assign(ctx, { chainId: async () => SN_MAIN });
    const text = "DTICKET:0x123:new_game:1:0,0xabc,0";
    await connect(main, out, options({ approvals: [text], limits: ["1:DTICKET"] }));
    const asked = readAgentRequest(new URL(String(results[0]!.link)).hash)!;
    expect(asked.approvals![0]!.amount).toBe(ONE.toString());
    await expect(parseApproval(setUp().ctx, text)).rejects.toThrow();
    await expect(parseApproval(main, "DTICKET:0x123:approve:1")).rejects.toThrow();
  });
});

it("waits for the requested Open mode, rejects mixed flags and ignores a restricted registration", async () => {
  const { ctx, out, classes } = setUp();
  classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
  await connect(ctx, out, options({ open: true, limits: ["12:STRK"] }));
  const pending = await store.loadRequest("sepolia");
  expect(pending?.request).toMatchObject({ v: 4, open: true, limits: { spending: [{ amount: String(12n * ONE) }] } });
  expect((await refusalOf(connect(ctx, out, options({ open: true, asks: ["send"] })))).code).toBe("usage");
  expect((await refusalOf(connect(ctx, out, once({ asks: ["send"] })))).code).toBe("usage");
  registry.found = [await registration(ACCOUNT, 101, { policyVersion: 2 })];
  expect((await refusalOf(connect(ctx, out, once()))).code).toBe("no_session");
  registry.found = [await registration(ACCOUNT, 102, { policyVersion: 2, allowedMethods: [OPEN_ACCESS] })];
  await connect(ctx, out, once());
  expect((await store.loadSessions("sepolia"))[0]?.session.allowedMethods).toEqual([OPEN_ACCESS]);
});

it("ignores an Open registration while waiting for a Restricted session", async () => {
  const { ctx, out, classes } = setUp();
  classes.set(ACCOUNT, AGENT_ACCOUNT_CLASS_HASH);
  await connect(ctx, out, options({ asks: ["send"] }));
  registry.found = [await registration(ACCOUNT, 105, { allowedMethods: [OPEN_ACCESS] })];
  expect((await refusalOf(connect(ctx, out, once()))).code).toBe("no_session");
  expect(await store.loadSessions("sepolia")).toEqual([]);
});

it("resolves the same extended token aliases for limits and bounded operations", async () => {
  const { ctx } = setUp();
  const { parseLimits } = await import("../src/commands/connect.ts");
  const limits = await parseLimits(ctx, { limits: ["1:wstETH"] });
  const { policy } = await parseApproval(ctx, "wstETH:0x1234:buy:1");
  expect(limits?.spending).toEqual([{ token: policy.token, amount: policy.amount }]);
});

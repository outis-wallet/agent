import { SN_MAIN, base64UrlEncode, selector, toHex, utf8 } from "../src/core/index.ts";
import { typedData } from "starknet";
import { describe, expect, it } from "vitest";
import { approvalTokens, boundedApprovalCall, methodLeaf, SessionKey, agentRequestLink, fingerprint, readAgentRequest, type AgentRequest } from "../src/index.ts";

const key = SessionKey.generate();
const game = {
  types: {
    StarknetDomain: [
      { name: "name", type: "shortstring" },
      { name: "version", type: "shortstring" },
      { name: "chainId", type: "shortstring" },
      { name: "revision", type: "shortstring" },
    ],
    Game: [
      { name: "game", type: "shortstring" },
      { name: "game_id", type: "felt" },
      { name: "context", type: "felt" },
    ],
  },
  domain: { name: "arbiter", version: "1", chainId: "SN_SEPOLIA", revision: "1" },
};

function request(): AgentRequest {
  const { StarknetDomain: _, ...types } = game.types;
  return {
    v: 1,
    chainId: "0x534e5f5345504f4c4941",
    pubkey: toHex(key.signer.pubkey),
    guid: toHex(key.guid),
    metadata: JSON.stringify({ agent: "test", at: 1 }),
    name: "Claude Code",
    asks: ["send"],
    methods: [{ contract: "0x4a1", entrypoint: "play", selector: toHex(selector("play")), why: "to play Foo" }],
    messages: [
      {
        domain: game.domain,
        primaryType: "Game",
        types,
        domainHash: typedData.getStructHash(game.types, "StarknetDomain", game.domain, "1"),
        typeHash: typedData.getTypeHash(game.types, "Game", "1"),
      },
    ],
  };
}

const fragmentOf = (value: unknown) => `#agent=${base64UrlEncode(utf8(JSON.stringify(value)))}`;

/** STRK's address on Starknet, as toHex writes it. */
const STRK = toHex(0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938dn);

/** A small seeded random generator (mulberry32), so a failing run can be found again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("agent request", () => {
  it("reads back what the link carries", () => {
    const link = new URL(agentRequestLink("https://key.outis.xyz/", request()));
    expect(link.pathname).toBe("/");
    expect(readAgentRequest(link.hash)).toEqual(request());
  });

  it("isn't one when the fragment is something else", () => {
    expect(readAgentRequest("#setup")).toBeUndefined();
    expect(readAgentRequest("")).toBeUndefined();
  });

  it("refuses a GUID that isn't the key's", () => {
    expect(() => readAgentRequest(fragmentOf({ ...request(), guid: toHex(key.guid + 1n) }))).toThrow(/GUID/);
  });

  it("refuses a selector that isn't its entry point's", () => {
    const tampered = { ...request(), methods: [{ contract: "0x4a1", entrypoint: "play", selector: toHex(selector("transfer")) }] };
    expect(() => readAgentRequest(fragmentOf(tampered))).toThrow(/selector/);
  });

  it("refuses a kind of message whose hashes aren't its own", () => {
    const [message] = request().messages;
    const wrongType = { ...request(), messages: [{ ...message, typeHash: toHex(1n) }] };
    expect(() => readAgentRequest(fragmentOf(wrongType))).toThrow(/type/);
    const wrongDomain = { ...request(), messages: [{ ...message, domain: { ...game.domain, name: "other" } }] };
    expect(() => readAgentRequest(fragmentOf(wrongDomain))).toThrow(/domain/);
  });

  it("refuses what it can't read", () => {
    expect(() => readAgentRequest("#agent=not-base64-json")).toThrow();
    expect(() => readAgentRequest(fragmentOf({ ...request(), v: 5 }))).toThrow(/version/);
  });

  // starknet.js doesn't escape the separators in a type's names, so a field named for the rest of a
  // type hashes as that type: the keychain would show one layout (the fields as the request lists
  // them) for a type hash that is another's (Bramble's finding). The typed-data crate
  // refuses the names; since 2026-10-24 a request's hashes are checked by it, so such a kind is no
  // kind, though its hashes are what starknet.js computes for it.
  it("refuses a kind of message whose types carry a separator, though starknet.js hashes it", () => {
    const types = { ...game.types, Game: [{ name: 'game":"shortstring","game_id":"felt","context', type: "felt" }] };
    const claimed = { domainHash: typedData.getStructHash(types, "StarknetDomain", game.domain, "1"), typeHash: typedData.getTypeHash(types, "Game", "1") };
    // The decoy's type hash is the honest type's: a session allowing it allows honest Game messages.
    expect(BigInt(claimed.typeHash)).toBe(BigInt(typedData.getTypeHash(game.types, "Game", "1")));
    const { StarknetDomain: _, ...own } = types;
    const decoy = { ...request(), messages: [{ domain: game.domain, primaryType: "Game", types: own, ...claimed }] };
    expect(() => readAgentRequest(fragmentOf(decoy))).toThrow(/can't hash/);
  });

  it("reads back the limits the agent proposes, and a request without them has none", () => {
    const limits = { spending: [{ token: STRK, amount: "10000000000000000000" }], fees: "2000000000000000000", days: 1 };
    expect(readAgentRequest(fragmentOf({ ...request(), limits }))).toEqual({ ...request(), limits });
    expect(readAgentRequest(fragmentOf(request()))).not.toHaveProperty("limits");
  });

  it("refuses limits it can't take as they are", () => {
    const good = { spending: [{ token: STRK, amount: "10" }], fees: "2", days: 7 };
    const bad: [string, unknown][] = [
      ["not an object", "10 STRK"],
      ["no spending list", { ...good, spending: undefined }],
      ["a token that isn't an address", { ...good, spending: [{ token: "STRK", amount: "10" }] }],
      ["a negative amount", { ...good, spending: [{ token: STRK, amount: "-1" }] }],
      ["an amount with a leading zero", { ...good, spending: [{ token: STRK, amount: "010" }] }],
      ["an amount as a number", { ...good, spending: [{ token: STRK, amount: 10 }] }],
      ["an amount over 128 bits", { ...good, spending: [{ token: STRK, amount: (1n << 128n).toString() }] }],

      ["too many tokens", { ...good, spending: Array.from({ length: 9 }, (_, i) => ({ token: toHex(BigInt(i + 1)), amount: "1" })) }],
      ["a fee budget as a number", { ...good, fees: 2 }],
      ["a session length the keychain doesn't offer", { ...good, days: 365 }],
    ];
    for (const [why, limits] of bad) expect(() => readAgentRequest(fragmentOf({ ...request(), limits })), why).toThrow(/limit|fee|length|token/);
  });

  it("refuses a token limited twice, though written two ways", () => {
    const limits = { spending: [{ token: STRK, amount: "1" }, { token: STRK.replace("0x", "0x0"), amount: "2" }], fees: "2", days: 7 };
    expect(STRK.replace("0x", "0x0")).not.toBe(STRK);
    expect(() => readAgentRequest(fragmentOf({ ...request(), limits }))).toThrow(/twice/);
  });

  it("refuses limits for a request that asks for nothing, which only connects the bot", () => {
    const limits = { spending: [], fees: "1", days: 1 };
    expect(() => readAgentRequest(fragmentOf({ ...request(), asks: [], methods: [], messages: [], limits }))).toThrow(/asks for nothing/);
  });

  it("gives back only the limits' own fields, written from what was checked", () => {
    const limits = { spending: [{ token: "0x04718F5A0FC34CC1AF16A1CDEE98FFB20C31F5CD61D6AB07201858F4287C938D", amount: "5", note: "x" }], period: 86_400, fees: "0", days: 30, extra: true };
    // A period from an earlier CLI, or any other field, doesn't come through. The limits are totals.
    expect(readAgentRequest(fragmentOf({ ...request(), limits }))?.limits).toEqual({ spending: [{ token: STRK, amount: "5" }], fees: "0", days: 30 });
  });

  // Every well-formed proposal reads back as it was written, and a copy with a few characters of its
  // JSON changed is either refused or reads as limits that pass the same checks again. A few hundred
  // runs with the suite, more with AGENT_REQUEST_RUNS=20000.
  const runs = Number(process.env.AGENT_REQUEST_RUNS ?? 300);
  it("reads well-formed limits back unchanged, and damaged ones as valid limits or not at all", { timeout: Math.max(5_000, runs * 10) }, () => {
    const random = seeded(Number(process.env.AGENT_REQUEST_SEED ?? 20261208));
    const amount = () => (random() < 0.1 ? "0" : String(BigInt(1 + Math.floor(random() * 1e9)) * 10n ** BigInt(Math.floor(random() * 20))));
    for (let run = 0; run < runs; run++) {
      const tokens = [...new Set(Array.from({ length: Math.floor(random() * 4) }, () => toHex(BigInt(1 + Math.floor(random() * 6)))))];
      const limits = {
        spending: tokens.map((token) => ({ token, amount: amount() })),
        fees: amount(),
        days: [1, 7, 30][Math.floor(random() * 3)]!,
      };
      expect(readAgentRequest(fragmentOf({ ...request(), limits }))?.limits).toEqual(limits);
      const json = JSON.stringify({ ...request(), limits });
      const at = json.indexOf('"limits"');
      const chars = [...json];
      for (let change = 0; change < 1 + Math.floor(random() * 3); change++) {
        const i = at + Math.floor(random() * (json.length - at));
        chars[i] = '0123456789x",:{}[]-'[Math.floor(random() * 19)]!;
      }
      let read: AgentRequest | undefined;
      try {
        read = readAgentRequest(`#agent=${base64UrlEncode(utf8(chars.join("")))}`);
      } catch {
        continue;
      }
      // Read back, it must pass the checks again and read the same.
      if (read?.limits) expect(readAgentRequest(fragmentOf(read))?.limits).toEqual(read.limits);
    }
  });

  it("shows the key as eight hex digits", () => {
    expect(fingerprint(0x1234abcdefn)).toBe("0000-0012-34AB-CDEF");
    expect(fingerprint(0xffff_1111_2222_3333_4444n)).toBe("1111-2222-3333-4444");
  });
});

describe("transaction-scoped approvals", () => {
  const policy = { token: "0xb", amount: "5", spender: "0xc", entrypoint: "buy", calldata: ["0xd", "0xe"] };
  it("matches the Cairo vector, including its full-width selector", () => {
    const call = boundedApprovalCall(policy);
    expect(call.to).toBe(0n);
    expect(call.selector).toBe(0x5c982d2af02add4b6add60587386e9911fcebf5157ac7903e83051ff3175707n);
    expect(methodLeaf({ contract: call.to, selector: call.selector })).toBeGreaterThan(0n);
    expect(boundedApprovalCall({ ...policy, calldata: ["0xd", "0xf"] }).selector).not.toBe(call.selector);
  });
  const token = toHex(approvalTokens(SN_MAIN)[0]!.address);
  const approval = { ...policy, token };
  const valid = {
    ...request(), chainId: toHex(SN_MAIN), v: 2, approvals: [approval], methods: [], asks: [], messages: [],
    limits: { spending: [{ token, amount: "5" }], fees: "1", days: 1 },
  };
  it("round trips only as v2 with a sufficient bounded budget", () => {
    expect(readAgentRequest(fragmentOf(valid))).toEqual(valid);
    for (const patch of [
      { v: 1 }, { approvals: [] }, { approvals: [approval, approval] }, { limits: undefined },
      { methods: [{ contract: "0x0", entrypoint: "buy", selector: toHex(selector("buy")) }] },
      { methods: [{ contract: approval.spender, entrypoint: "buy", selector: toHex(selector("buy")) }] },
    ]) expect(() => readAgentRequest(fragmentOf({ ...valid, ...patch }))).toThrow();
  });
  it("accepts an arbitrary token address only with its matching bounded budget", () => {
    const other = "0x123456";
    const changed = { ...valid, approvals: [{ ...approval, token: other }],
      limits: { ...valid.limits, spending: [{ token: other, amount: "5" }] } };
    expect(readAgentRequest(fragmentOf(changed))).toEqual(changed);
    expect(() => readAgentRequest(fragmentOf({ ...changed, limits: valid.limits }))).toThrow();
  });
  it("rejects raw approvals and malformed or excessive grants", () => {
    for (const patch of [
      { token: "0x1" }, { amount: "6" }, { amount: "0" }, { amount: String(1n << 128n) }, { spender: token },
      { spender: "0x0" }, { entrypoint: "approve" }, { entrypoint: "setApprovalForAll" }, { calldata: ["-1"] },
      { calldata: [toHex(1n << 252n)] }, { calldata: Array(129).fill("0x1") },
    ]) expect(() => readAgentRequest(fragmentOf({ ...valid, approvals: [{ ...approval, ...patch }] }))).toThrow();
  });
});

it("requires an explicit Open request without restricted actions, preserving scoped messages", () => {
  const open = { ...request(), v: 4, open: true, asks: [], methods: [], limits: { spending: [], fees: "1", days: 7 } };
  expect(readAgentRequest(fragmentOf(open))).toEqual(open);
  for (const change of [{v: 3}, {open: false}, {open: undefined}, {limits: undefined},
    {asks: ["send"]}, {methods: request().methods}, {approvals: []}]) {
    expect(() => readAgentRequest(fragmentOf({...open, ...change}))).toThrow();
  }
});

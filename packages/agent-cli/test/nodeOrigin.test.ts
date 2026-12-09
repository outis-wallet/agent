import { SN_MAIN, toHex } from "@outis-wallet/agent/core";
import { RpcProvider } from "starknet";
import { afterEach, describe, expect, it, vi } from "vitest";
import { network } from "../src/config.ts";
import { context } from "../src/context.ts";
import { nodeHeaders, withNodeOrigin } from "../src/nodeOrigin.ts";

// Outis's nodes answer the wallet only, which they tell by the origin a request names. The mainnet
// node refused the CLI with 403, as it named none (user, 2026-12-08: "let's do origin
// https://key.outis.xyz for simple deterrance for now"). The CLI names that origin to Outis's node,
// and to nothing else it talks to.

const ORIGIN = "https://key.outis.xyz";
const PROVER = "https://prover.example/prove";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A `fetch` that answers a chain id and keeps what it was asked. */
function recording() {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const plain = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ url: String(input instanceof Request ? input.url : input), init });
    const id = typeof init?.body === "string" ? (JSON.parse(init.body) as { id?: number }).id : 1;
    return Response.json({ jsonrpc: "2.0", id, result: toHex(SN_MAIN) });
  }) as typeof fetch;
  return { asked, plain };
}

const originOf = (init: RequestInit | undefined) => new Headers(init?.headers).get("origin");

describe("the origin the CLI names to a node", () => {
  it("is the wallet's on Outis's two nodes, and none on a devnet", () => {
    expect(network("mainnet").rpcOrigin).toBe(ORIGIN);
    expect(network("sepolia").rpcOrigin).toBe(ORIGIN);
    expect(network("devnet").rpcOrigin).toBeUndefined();
    expect(nodeHeaders(network("mainnet"))).toEqual({ origin: ORIGIN });
    expect(nodeHeaders(network("devnet"))).toEqual({});
  });

  it("is none for a node the bot names itself", () => {
    vi.stubEnv("OUTIS_RPC_URL", "https://node.example/rpc/v0_10");
    expect(network("mainnet").rpcOrigin).toBeUndefined();
    expect(nodeHeaders(network("mainnet"))).toEqual({});
    const { plain } = recording();
    // Nothing is wrapped. The same fetch comes back.
    expect(withNodeOrigin(plain, network("mainnet"))).toBe(plain);
  });

  it("goes with a request to Outis's node, which is otherwise sent as it was", async () => {
    const { asked, plain } = recording();
    const net = network("mainnet");
    const sends = withNodeOrigin(plain, net);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "starknet_chainId", params: [] });
    await sends(net.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe(net.rpcUrl);
    expect(originOf(asked[0]!.init)).toBe(ORIGIN);
    expect(new Headers(asked[0]!.init!.headers).get("content-type")).toBe("application/json");
    expect(asked[0]!.init!.method).toBe("POST");
    expect(asked[0]!.init!.body).toBe(body);
  });

  it("goes to nothing else, so the short-link service, a prover, the other network's node and a longer path never see it", async () => {
    const { asked, plain } = recording();
    const net = network("mainnet");
    const sends = withNodeOrigin(plain, net);
    const others = [net.shortenerUrl!, PROVER, network("sepolia").rpcUrl, `${net.rpcUrl}/extra`, `${net.rpcUrl}?x=1`, net.keychainUrl];
    for (const url of others) {
      const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
      await sends(url, init);
      const last = asked.at(-1)!;
      expect(last.url).toBe(url);
      // Each is handed on untouched, as the very same request.
      expect(last.init).toBe(init);
      expect(originOf(last.init)).toBeNull();
    }
    await sends(new URL(PROVER));
    expect(originOf(asked.at(-1)!.init)).toBeNull();
  });

  it("goes with a request given as a URL or a Request, too", async () => {
    const { asked, plain } = recording();
    const net = network("mainnet");
    const sends = withNodeOrigin(plain, net);
    await sends(new URL(net.rpcUrl), { method: "POST", body: "{}" });
    expect(originOf(asked.at(-1)!.init)).toBe(ORIGIN);
    await sends(new Request(net.rpcUrl, { method: "POST", headers: { "x-kept": "1" }, body: "{}" }));
    expect(originOf(asked.at(-1)!.init)).toBe(ORIGIN);
    expect(new Headers(asked.at(-1)!.init!.headers).get("x-kept")).toBe("1");
  });

  it("is what the CLI's own node client sends, through the fetch a command runs with", async () => {
    const { asked, plain } = recording();
    const ctx = context("mainnet");
    vi.stubGlobal("fetch", withNodeOrigin(plain, ctx.network));
    expect(await ctx.chainId()).toBe(SN_MAIN);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe("https://rpc.outis.xyz/mainnet/rpc/v0_10");
    expect(originOf(asked[0]!.init)).toBe(ORIGIN);
  });

  it("is among the headers starknet.js sends for the private commands, beside its own", () => {
    // starknet.js keeps the fetch it found when it was loaded, so its client is given the header itself.
    const net = network("mainnet");
    const node = new RpcProvider({ nodeUrl: net.rpcUrl, headers: nodeHeaders(net) });
    const sent = new Headers((node.channel as unknown as { headers: Record<string, string> }).headers);
    expect(sent.get("origin")).toBe(ORIGIN);
    expect(sent.get("content-type")).toBe("application/json");
  });
});

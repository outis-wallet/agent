import { SN_MAIN, SN_SEPOLIA, toHex } from "@outis-wallet/agent/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { network } from "../src/config.ts";
import { context } from "../src/context.ts";

// The networks a bot can be on (mainnet since 0.3.2; user, 2026-12-08: "we do need mainnet"). The
// wallet names its network in the message it gives the bot. The chain is part of what the bot asks
// for and signs, so the node must be on the network named.

/** A node that answers its chain id, and nothing else. */
const nodeOn = (chainId: bigint) =>
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => Response.json({ jsonrpc: "2.0", id: (JSON.parse(init.body as string) as { id: number }).id, result: toHex(chainId) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the network of a command that names none", () => {
  const homes: string[] = [];
  const homeWith = async (accounts: string[]) => {
    const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = await mkdtemp(join(tmpdir(), "outis-cli-network-"));
    homes.push(home);
    for (const name of accounts) {
      await mkdir(join(home, "v5", name), { recursive: true });
      await writeFile(join(home, "v5", name, "account.json"), JSON.stringify({ account: "0xa11ce" }));
    }
    vi.stubEnv("OUTIS_AGENT_HOME", home);
  };
  it("ignores accounts kept in the previous class's home", async () => {
    await homeWith([]);
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const old = join(process.env.OUTIS_AGENT_HOME!, "mainnet");
    await mkdir(old);
    await writeFile(join(old, "account.json"), JSON.stringify({ account: "0xa11ce" }));
    expect(network().name).toBe("sepolia");
  });
  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  it("is Sepolia for a bot with no account yet", async () => {
    await homeWith([]);
    expect(network().name).toBe("sepolia");
  });

  it("is the one network the bot has an account on", async () => {
    await homeWith(["mainnet"]);
    expect(network().name).toBe("mainnet");
    // Named, the flag or the environment decides.
    expect(network("sepolia").name).toBe("sepolia");
    vi.stubEnv("OUTIS_NETWORK", "sepolia");
    expect(network().name).toBe("sepolia");
  });

  it("has to be named by a bot with an account on two networks", async () => {
    await homeWith(["sepolia", "mainnet"]);
    expect(() => network()).toThrow("You have an account on sepolia and mainnet: name the network with --network");
    expect(network("mainnet").name).toBe("mainnet");
  });
});

describe("the network a bot is on", () => {
  it("is Sepolia unless named, and mainnet by name, each with Outis's node for it", () => {
    expect(network("sepolia")).toMatchObject({ name: "sepolia", rpcUrl: "https://rpc.outis.xyz/sepolia/rpc/v0_10", chainId: SN_SEPOLIA });
    expect(network("mainnet")).toMatchObject({ name: "mainnet", rpcUrl: "https://rpc.outis.xyz/mainnet/rpc/v0_10", keychainUrl: "https://outis.xyz/agent", chainId: SN_MAIN });
    expect(() => network("goerli")).toThrow(/sepolia or mainnet or devnet/);
  });

  it("is the node's own chain, and a node on another network than the one named is refused", async () => {
    nodeOn(SN_MAIN);
    expect(await context("mainnet").chainId()).toBe(SN_MAIN);
    // A mainnet node given under the name Sepolia, as OUTIS_RPC_URL could.
    await expect(context("sepolia").chainId()).rejects.toMatchObject({ code: "usage" });
    nodeOn(SN_SEPOLIA);
    await expect(context("mainnet").chainId()).rejects.toMatchObject({ code: "usage" });
    // A devnet's chain is its own: any is taken.
    expect(await context("devnet").chainId()).toBe(SN_SEPOLIA);
  });
});

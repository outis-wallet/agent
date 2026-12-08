import { Rpc } from "@outis-wallet/agent/core";
import { network, type Network } from "./config.ts";
import { CliError } from "./output.ts";
import { agentAccount, currentSession, loadSessions, type StoredSession } from "./store.ts";

export type Context = {
  network: Network;
  rpc: Rpc;
  chainId(): Promise<bigint>;
  /** The latest block's timestamp, in seconds: what expiry is measured against. */
  now(): Promise<bigint>;
};

export function context(networkName?: string): Context {
  const net = network(networkName);
  const rpc = new Rpc(net.rpcUrl);
  let chainId: Promise<bigint> | undefined;
  return {
    network: net,
    rpc,
    // The node's own word, checked against the network named: the chain is in what the bot asks for and signs.
    chainId: () =>
      (chainId ??= rpc.chainId().then((id) => {
        if (net.chainId !== undefined && id !== net.chainId) {
          throw new CliError("usage", `The node at ${net.rpcUrl} isn't on ${net.name}`, "Name the node's network with --network (sepolia or mainnet), or give a node of this network in OUTIS_RPC_URL");
        }
        return id;
      })),
    async now() {
      const block = await rpc.request<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" });
      return BigInt(block.timestamp);
    },
  };
}

/**
 * The agent's account: the one kept in account.json, else the one its newest session is on, ended or
 * not. Reading what it holds needs no session.
 */
export async function requireAccount(ctx: Context): Promise<bigint> {
  const account = await agentAccount(ctx.network.name);
  if (account !== undefined) return account;
  throw new CliError(
    "not_connected",
    "Not connected to an account yet",
    "Ask the user to add you in their Outis wallet (Accounts → Add account → AI agent), then follow the message it shows",
  );
}

/**
 * The sessions kept on the agent's account, which is the one every read shows (requireAccount). A
 * session kept on any other account is never acted in.
 */
export async function ownSessions(ctx: Context): Promise<StoredSession[]> {
  const account = await requireAccount(ctx);
  return (await loadSessions(ctx.network.name)).filter((s) => s.account === account);
}

/** The session to act in: the newest one on the agent's account that hasn't expired. */
export async function requireSession(ctx: Context): Promise<StoredSession> {
  const sessions = await ownSessions(ctx);
  if (sessions.length === 0) {
    throw new CliError(
      "no_session",
      "No permissions yet",
      "When a task needs one, run `outis connect` with what it needs (--ask, --method, --message), and send the user the link and the code it prints",
    );
  }
  const current = currentSession(sessions, await ctx.now());
  if (!current) {
    throw new CliError("session_expired", "Every session has expired", "Run `outis connect` for a new one");
  }
  return current;
}

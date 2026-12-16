import { sessionHash, supportedAgentClass, supportsNewSessions } from "@outis-wallet/agent";
import { Rpc, selector, toHex } from "@outis-wallet/agent/core";
import { network, type Network } from "./config.ts";
import { CliError } from "./output.ts";
import { agentAccount, newestFirst, loadSessions, type StoredSession } from "./store.ts";

export type Context = {
  sessionHash?: bigint;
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

/** Only an account still being deployed can have no class while connect waits. */
export async function checkAgentClass(ctx: Context, account: bigint, waiting = false): Promise<boolean> {
  const deployed = await ctx.rpc.classHashAt(account);
  if (waiting && deployed === undefined) return false;
  if (!supportedAgentClass(deployed)) {
    throw new CliError("not_connected", "This account needs a supported Outis agent class.", "Add a new AI agent in Outis and connect to its address");
  }
  return true;
}

/**
 * The agent's account: the one kept in account.json, else the one its newest session is on, ended or
 * not. Reading what it holds needs no session.
 */
export async function requireAccount(ctx: Context): Promise<bigint> {
  const account = await agentAccount(ctx.network.name);
  if (account !== undefined) {
    await checkAgentClass(ctx, account);
    return account;
  }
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
  const sessions = (await loadSessions(ctx.network.name)).filter((s) => s.account === account);
  if (ctx.sessionHash === undefined) return sessions;
  const pinned = sessions.find((s) => s.hash === ctx.sessionHash);
  if (!pinned) throw new CliError("no_session", `No session ${toHex(ctx.sessionHash)} on this account`, "Run `outis status --json`");
  if (sessionHash(pinned.session, await ctx.chainId(), account) !== ctx.sessionHash) {
    throw new CliError("no_session", "The stored session does not match the requested hash");
  }
  return [pinned];
}

/** The newest session by default, or the exact session named for a budget lookup. */
export async function requireSession(ctx: Context, hash?: bigint): Promise<StoredSession> {
  if (hash === undefined) {
    return selectSession(ctx, async (stored) => {
      await checkRegistration(ctx, stored);
      return stored;
    });
  }
  const stored = (await ownSessions(ctx)).find((s) => s.hash === hash);
  if (!stored) throw new CliError("no_session", `No session ${toHex(hash)} on this account`, "Run `outis status --json`");
  if (stored.session.expiresAt < await ctx.now()) throw new CliError("session_expired", `Session ${toHex(hash)} has expired`);
  await checkRegistration(ctx, stored);
  return stored;
}

/** Registration is tied to the current owner generation. Revocation is tracked separately. */
export async function checkRegistration(ctx: Context, stored: StoredSession): Promise<void> {
  if (stored.session.policyVersion !== 2) throw new CliError("session_expired", "Legacy session. Upgrade the account in Outis and request fresh approval.");
  if (!supportsNewSessions(await ctx.rpc.classHashAt(stored.account))) {
    throw new CliError("not_connected", "Approval & Send Limits require the Outis 0.6.1 agent class.");
  }
  const [registered, revoked] = await Promise.all(["is_session_registered", "is_session_revoked"].map(
    (name) => ctx.rpc.call(stored.account, selector(name), [stored.hash]),
  ));
  if (registered?.[0] !== 1n || revoked?.[0] !== 0n) {
    throw new CliError("session_expired", `Session ${toHex(stored.hash)} is no longer active`, "Run `outis connect` for a new one");
  }
}

/** Try complete sessions, newest first. Only policy failures allow another candidate.
 * The callback must be read-only. Submission and signing happen once, after selection. */
export async function selectSession<T>(ctx: Context, preflight: (s: StoredSession) => Promise<T>): Promise<T> {
  const candidates = newestFirst(await ownSessions(ctx));
  if (!candidates.length) throw new CliError("no_session", "No permissions yet", "Run `outis connect` with --ask, --method, --message, --approval or explicit --open");
  const now = await ctx.now();
  let failure: CliError | undefined;
  for (const candidate of candidates) {
    if (candidate.session.policyVersion !== 2) {
      const error = new CliError("session_expired", "Legacy session. Upgrade the account in Outis and request fresh approval.");
      if (ctx.sessionHash !== undefined) throw error;
      failure ??= error;
      continue;
    }
    if (candidate.session.expiresAt < now) {
      if (ctx.sessionHash !== undefined) throw new CliError("session_expired", `Session ${toHex(candidate.hash)} has expired`);
      continue;
    }
    try {
      return await preflight(candidate);
    } catch (e) {
      if (ctx.sessionHash !== undefined || !(e instanceof CliError) || !["method_not_allowed", "session_expired", "over_budget"].includes(e.code)) throw e;
      // Each preflight checks the method or message first. Keep the most relevant matching failure.
      const priority = ["method_not_allowed", "session_expired", "over_budget"];
      if (!failure || priority.indexOf(e.code) > priority.indexOf(failure.code)) failure = e;
    }
  }
  throw failure ?? new CliError("session_expired", "Every session has expired", "Run `outis connect` for a new one");
}

import { SN_MAIN, SN_SEPOLIA } from "@outis-wallet/agent/core";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Where the CLI talks to and where it keeps its files. Everything can be set from the environment, so
// an agent's harness can point it elsewhere without flags.

export type Network = {
  name: string;
  /** Starknet JSON-RPC 0.10. */
  rpcUrl: string;
  /**
   * Where the link the user opens to approve a session points: the site's /agent page, which the Outis
   * extension takes it from into its own wallet, and which says how to open it without the extension
   * (the README's "How an agent gets a session"). The hosted keychain at key.outis.xyz is retired: it
   * sends links made for it to the site's home page, which the extension takes them from too.
   */
  keychainUrl: string;
  /**
   * Outis's short-link service, where the network has one: it takes a link to an Outis page and
   * answers a short one that opens it, for thirty minutes. A bot's link is long, and some harnesses
   * cut it or filter its characters (user, 2026-12-08). None on a devnet: the service takes only
   * links to outis.xyz.
   */
  shortenerUrl?: string;
  /**
   * The chain the network's node must be on. A node on another chain is refused (context.ts): a bot
   * pointed at a mainnet node under the name "sepolia" would keep its mainnet key and sessions among
   * its Sepolia ones. None for a devnet, whose chain is its own.
   */
  chainId?: bigint;
  /**
   * The origin the CLI names in its requests to the node, where the node is Outis's own. It is the
   * wallet's origin, which Outis's nodes ask for (nodeOrigin.ts). A devnet has none, and a node the bot
   * names in OUTIS_RPC_URL is told nothing of Outis.
   */
  rpcOrigin?: string;
};

/** The wallet's origin, which Outis's nodes take requests from. */
const WALLET_ORIGIN = "https://key.outis.xyz";

const NETWORKS: Record<string, Network> = {
  // Outis's Sepolia node also answers requests that name no origin, as the CLI's were before 0.3.2.
  sepolia: { name: "sepolia", rpcUrl: "https://rpc.outis.xyz/sepolia/rpc/v0_10", keychainUrl: "https://outis.xyz/agent", shortenerUrl: "https://outis.xyz/api/shorten", chainId: SN_SEPOLIA, rpcOrigin: WALLET_ORIGIN },
  // Starknet mainnet (since 0.3.2; user, 2026-12-08: "we do need mainnet"). A wallet on mainnet tells
  // its bot to name it (`--network mainnet`), and the bot's key, account and sessions there are kept
  // apart from its Sepolia ones. Outis's mainnet node answers only requests that name the wallet's origin.
  mainnet: { name: "mainnet", rpcUrl: "https://rpc.outis.xyz/mainnet/rpc/v0_10", keychainUrl: "https://outis.xyz/agent", shortenerUrl: "https://outis.xyz/api/shorten", chainId: SN_MAIN, rpcOrigin: WALLET_ORIGIN },
  devnet: { name: "devnet", rpcUrl: "http://127.0.0.1:5050/rpc", keychainUrl: "http://localhost:5173" },
};

export const DEFAULT_NETWORK = "sepolia";

/**
 * The network a command is for where none is named: the one the bot has an account on, where that is
 * exactly one. A bot set up on mainnet then stays on mainnet without `--network` on every command
 * (user, 2026-12-08). Left to itself the CLI fell back to Sepolia, found nothing there and said the
 * bot wasn't connected. With an account on more than one network, the bot has to say which.
 */
function rememberedNetwork(): string | undefined {
  const used = Object.keys(NETWORKS).filter((name) => ["account.json", "sessions.json"].some((file) => existsSync(join(home(), name, file))));
  if (used.length > 1) throw new Error(`You have an account on ${used.join(" and ")}: name the network with --network`);
  return used[0];
}

export function network(name = process.env.OUTIS_NETWORK ?? rememberedNetwork() ?? DEFAULT_NETWORK): Network {
  const known = NETWORKS[name];
  if (!known) throw new Error(`Unknown network "${name}": use ${Object.keys(NETWORKS).join(" or ")}`);
  const rpcUrl = process.env.OUTIS_RPC_URL ?? known.rpcUrl;
  return {
    ...known,
    rpcUrl,
    // Outis's origin goes to Outis's node only, never to one the bot names.
    rpcOrigin: rpcUrl === known.rpcUrl ? known.rpcOrigin : undefined,
    keychainUrl: process.env.OUTIS_KEYCHAIN_URL ?? known.keychainUrl,
    // Set to nothing, no short link is asked for.
    shortenerUrl: process.env.OUTIS_SHORTENER_URL === undefined ? known.shortenerUrl : process.env.OUTIS_SHORTENER_URL || undefined,
  };
}

/** The CLI's own directory: a session key and the sessions found for it, per network. */
export function home(): string {
  // A separate home keeps the original bot's key, requests and pinned sessions out of this class.
  return join(process.env.OUTIS_AGENT_HOME ?? join(homedir(), ".config", "outis", "agent"), "v5");
}

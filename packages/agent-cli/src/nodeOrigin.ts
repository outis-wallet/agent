import type { Network } from "./config.ts";

// Outis's own nodes answer Outis's wallet only, which they tell by the origin a request names. That
// keeps other sites and passing scanners off the nodes. It is a deterrent and not a lock. This file is
// public, and a client outside a browser can name any origin (user, 2026-12-08: "let's do origin
// https://key.outis.xyz for simple deterrance for now"). Until 0.3.2 the CLI named none, which
// Outis's Sepolia node takes and its mainnet node refuses with 403.
//
// The CLI names the wallet's origin to Outis's node and to nothing else. A node the bot names in
// OUTIS_RPC_URL, the short-link service and a prover (which is sent the viewing key) never see it.

/** The headers a request to the network's node carries beside its own. None for a node that isn't Outis's. */
export function nodeHeaders(network: Network): Record<string, string> {
  return network.rpcOrigin === undefined ? {} : { origin: network.rpcOrigin };
}

/**
 * `plain`, with the network's origin named in each request to the network's node, and every other
 * request handed on untouched. For the CLI's own node client, which sends with the global `fetch`.
 * starknet.js keeps the `fetch` it found when it was loaded, so its client is given `nodeHeaders`.
 */
export function withNodeOrigin(plain: typeof fetch, network: Network): typeof fetch {
  const { rpcOrigin, rpcUrl } = network;
  if (rpcOrigin === undefined) return plain;
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // Only the node's exact address gets the header, as the node client sends it. No other path or
    // query of its site does.
    if (url !== rpcUrl) return plain(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("origin", rpcOrigin);
    return plain(input, { ...init, headers });
  };
}

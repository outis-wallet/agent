import type { Network } from "./config.ts";

// A short link for the bot's link (since 0.3.1; user, 2026-12-08: "the raw url is too lengthy or has
// characters which some agent harness will filter"). Outis's short-link service keeps the link for
// thirty minutes, sealed with a key that only the short link holds, and sends whoever opens the short
// link on to it. The short link is a convenience: the full link is always printed beside it, and
// nothing waits on the service. A short link that the service can't be seen to send to the very link
// the CLI made is never shown.

/** How long the service is waited for. The bot's link works without it. */
const TIMEOUT_MS = 5_000;

export type ShortLink = { url: string; expiresIn: number };

/**
 * A short link that opens `link`, or undefined where the network has no service, the service doesn't
 * answer, or what it answers isn't a short link of its own site that leads to `link`.
 */
export async function shortLinkFor(network: Pick<Network, "shortenerUrl">, link: string): Promise<ShortLink | undefined> {
  if (!network.shortenerUrl) return undefined;
  try {
    const made = await fetch(network.shortenerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: link }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (made.status !== 201) return undefined;
    const { url, expiresIn } = (await made.json()) as { url?: unknown; expiresIn?: unknown };
    // Only a link of the service's own site, in the one form it makes: /s/ and 32 hex digits.
    // Nothing before or after it: no name, no query, no fragment.
    const site = new URL(network.shortenerUrl).origin;
    const id = typeof url === "string" && url.startsWith(`${site}/s/`) ? url.slice(site.length + 3) : "";
    if (typeof url !== "string" || !/^[0-9a-f]{32}$/.test(id)) return undefined;
    if (typeof expiresIn !== "number" || !Number.isInteger(expiresIn) || expiresIn <= 0) return undefined;
    // Read back, as a browser would open it: it must lead to the link that was made, and to no other.
    const opened = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const leadsTo =
      opened.status === 302
        ? opened.headers.get("location")
        : // A link too long for a redirect is opened by a page that sends the browser on to it.
          opened.status === 200
          ? /<meta http-equiv="refresh" content="0;url=([^"]*)">/.exec(await opened.text())?.[1]?.replaceAll("&amp;", "&")
          : undefined;
    return leadsTo === link ? { url, expiresIn } : undefined;
  } catch {
    return undefined;
  }
}

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { STRK, parseAmount, selector, toHex } from "@outis-wallet/agent/core";
import {
  type RequestedApproval,
  InvalidAgentRequestError,
  isOpenAccess,
  UNSUPPORTED_SESSION_METHODS,
  agentRequestLink,
  findRegisteredSessions,
  fingerprint,
  readAgentRequest,
  revisionOneMessage,
  type AgentRequest,
  type RequestedLimits,
  type RequestedMessage,
  type RequestedMethod,
} from "@outis-wallet/agent";
import { structHash, typeHash } from "@outis-wallet/typed-data";
import { shortString, type TypedData } from "starknet";
import { checkAgentClass, type Context } from "../context.ts";
import { CliError, type Printer } from "../output.ts";
import { parseApproval } from "./approval.ts";
import { resolveToken } from "./read.ts";
import { shortLinkFor } from "../shortLink.ts";
import { agentAccount, clearRequest, ensureKey, loadAccount, loadRequest, loadSessions, saveAccount, saveRequest, saveSessions, type StoredSession } from "../store.ts";

export { fingerprint, type AgentRequest };

// Pairing goes through the chain: the CLI prints a link with what it asks for, the user approves in the
// keychain, which registers the session from the agent account, and the CLI finds the registration by
// its key (the README's "How an agent gets a session").
//
// A link that asks for nothing only connects the bot (since 0.3.0). The user set the account up in
// their wallet first and gave the bot its address. The wallet funds and deploys the account when the
// user approves the link, and registers no session. So `connect --wait --account <address>` finishes
// once that account is deployed with the agent class. The bot asks for a session when a task needs one.

/** Methods no session gets: an allowance or an operator would let value leave outside the limits. */
const APPROVALS = new Set(["approve", "increase_allowance", "increaseAllowance", "set_approval_for_all", "setApprovalForAll"]);

/** `<contract>:<entrypoint>[:<why>]` */
export function parseMethod(text: string): RequestedMethod {
  const [contract = "", entrypoint = "", ...why] = text.split(":");
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(contract) || BigInt(contract) === 0n || BigInt(contract) >= 1n << 251n || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entrypoint)) {
    throw new CliError("usage", `"${text}" isn't <contract>:<entrypoint>[:<why>]`);
  }
  if (APPROVALS.has(entrypoint)) {
    throw new CliError("usage", `No session can call ${entrypoint}: an allowance would let value leave outside the limits`);
  }
  if (UNSUPPORTED_SESSION_METHODS.has(entrypoint)) throw new CliError("usage", "Unsupported session method");
  return { contract: toHex(BigInt(contract)), entrypoint, selector: toHex(selector(entrypoint)), ...(why.length && { why: why.join(":") }) };
}

function chainOf(value: unknown): bigint | undefined {
  if (value === undefined) return undefined;
  const text = String(value);
  return /^0x[0-9a-fA-F]+$/.test(text) ? BigInt(text) : BigInt(shortString.encodeShortString(text));
}

/** A kind of message, from an example of it: typed data in a file, for the network's chain. */
export async function parseMessage(file: string, chainId: bigint, why?: string): Promise<RequestedMessage> {
  let example: TypedData;
  try {
    example = JSON.parse(await readFile(file, "utf8")) as TypedData;
  } catch {
    throw new CliError("usage", `${file} isn't a typed data JSON file`);
  }
  try {
    example = revisionOneMessage(example);
  } catch (error) {
    throw new CliError("usage", `${file}: ${error instanceof Error ? error.message : "invalid typed data"}`);
  }
  // the chain is part of the domain hash: a message for another chain would never verify here
  if (chainOf(example.domain.chainId) !== chainId) throw new CliError("usage", `${file}: its domain names another chain than this network's`);
  const { StarknetDomain: _, ...types } = example.types;
  // Hashed by the wallet's core, as the keychain checks them and hashes a message of this kind to sign it.
  let hashes: { domainHash: string; typeHash: string };
  try {
    hashes = { domainHash: toHex(structHash(example.types, "StarknetDomain", example.domain, "1")), typeHash: toHex(typeHash(example.types, example.primaryType, "1")) };
  } catch (error) {
    throw new CliError("usage", `${file}: a kind of message the wallet can't hash (${error instanceof Error ? error.message : String(error)})`);
  }
  return {
    domain: example.domain,
    primaryType: example.primaryType,
    types: types as RequestedMessage["types"],
    ...hashes,
    ...(why && { why }),
  };
}

/** An address given with `--account`: not zero, and within the 251 bits an address has. */
function parseAccount(text: string): bigint {
  const address = /^0x[0-9a-fA-F]{1,64}$/.test(text) ? BigInt(text) : 0n;
  if (address === 0n || address >= 1n << 251n) throw new CliError("usage", `"${text}" isn't an address`);
  return address;
}

/** The agent's name a request's metadata was made with (`connect` writes it there), or undefined where it doesn't say. */
function nameIn(metadata: string): string | undefined {
  try {
    const { agent } = JSON.parse(metadata) as { agent?: unknown };
    return typeof agent === "string" && agent !== "" ? agent : undefined;
  } catch {
    return undefined;
  }
}

/** What `--for` takes, and the days each stands for: how long the session lasts. */
const SESSION_LENGTHS: Record<string, number> = { "1d": 1, "7d": 7, "30d": 30 };
const MAX_U128 = (1n << 128n) - 1n;

/** The flags a bot proposes its session's limits with. */
export type LimitOptions = { limits?: string[]; fees?: string; for?: string };

/**
 * The limits the bot proposes for the session it asks for, from its flags (since 0.3.0). Each is a total
 * for the whole session (user, 2026-12-08). `--limit 10:STRK` is what it may spend of a token, once per
 * token. `--fees` is the STRK its transactions may pay in fees (2 unless it says), and `--for` how long
 * the session lasts (7 days unless it says). With none of these flags there are none, and the wallet
 * suggests its own. Either way, the user sees them and can change any.
 */
export async function parseLimits(ctx: Context, options: LimitOptions): Promise<RequestedLimits | undefined> {
  const named = options.limits ?? [];
  if (named.length === 0 && options.fees === undefined && options.for === undefined) return undefined;
  const spending: RequestedLimits["spending"] = [];
  for (const text of named) {
    const at = text.lastIndexOf(":");
    if (at <= 0 || at === text.length - 1) throw new CliError("usage", `--limit ${text}: give an amount and a token, as 10:STRK`);
    const token = await resolveToken(ctx, text.slice(at + 1));
    const amount = parseAmount(text.slice(0, at), token.decimals);
    if (amount === undefined || amount > MAX_U128) throw new CliError("usage", `--limit ${text}: "${text.slice(0, at)}" isn't an amount of ${token.symbol}`);
    if (spending.some((limit) => BigInt(limit.token) === token.address)) throw new CliError("usage", `--limit names ${token.symbol} twice`);
    spending.push({ token: toHex(token.address), amount: amount.toString() });
  }
  const fees = parseAmount(options.fees ?? "2", STRK.decimals);
  if (fees === undefined || fees > MAX_U128) throw new CliError("usage", `--fees ${options.fees}: give an amount of STRK, as 2`);
  // Its own lengths only: a plain lookup would also find what every object has, such as `constructor`.
  const length = options.for ?? "7d";
  const days = Object.hasOwn(SESSION_LENGTHS, length) ? SESSION_LENGTHS[length] : undefined;
  if (days === undefined) throw new CliError("usage", `--for ${options.for}: give 1d, 7d or 30d`);
  return { spending, fees: fees.toString(), days };
}

/** What a bot must do with the account a session was found on, before it relies on it: anyone can register a session for its key on an account of their own. */
const ACCOUNT_CHECK = "Ask the user to check that this account is the address their wallet shows for you, before it is used or funded.";

/** Whether a request asks for nothing: it only connects the bot to the account the user set up for it. */
export function asksNothing(request: Pick<AgentRequest, "asks" | "methods" | "messages" | "approvals" | "open">): boolean {
  return !request.open && !request.approvals?.length && request.asks.length === 0 && request.methods.length === 0 && request.messages.length === 0;
}

export async function connect(
  ctx: Context,
  out: Printer,
  options: { name: string; open?: boolean; asks: string[]; methods: string[]; approvals?: string[]; messages: string[]; wait: boolean; timeoutSeconds: number; account?: string } & LimitOptions,
): Promise<void> {
  const name = ctx.network.name;
  const chainId = await ctx.chainId();
  // checked before anything is saved: a refused request leaves the pending one as it was
  if (options.open && (options.methods.length || options.asks.length || options.approvals?.length)) {
    throw new CliError("usage", "--open cannot be combined with --ask, --method or --approval. Use --message for scoped signatures.");
  }
  const open = options.open ? true as const : undefined;
  const methods = options.methods.map(parseMethod);
  const messages = await Promise.all(options.messages.map((file) => parseMessage(file, chainId)));
  const approvals = options.approvals?.length
    ? (await Promise.all(options.approvals.map((text) => parseApproval(ctx, text)))).map(({ policy }) => policy)
    : undefined;
  const limits = await parseLimits(ctx, open ? { ...options, fees: options.fees ?? "2" } : options);
  /** What this command's flags ask for. */
  const asked = { open, asks: options.asks, methods, messages, approvals, limits };
  // Limits are for a session: a link that asks for nothing only connects the bot, and the wallet refuses limits on it.
  if (limits && asksNothing(asked)) {
    throw new CliError("usage", "--limit, --fees and --for are for a session, and this asks for nothing", "Use --ask, --method, --message, --approval or explicit --open");
  }
  const named = options.account === undefined ? undefined : parseAccount(options.account);
  // The account the user named first stays the bot's. A bot set up before 0.3.0 kept none, and its
  // account is the one its sessions are on. Only `sync --account` changes it, on the user's word.
  const pinned = await agentAccount(name);
  if (named !== undefined && pinned !== undefined && named !== pinned) {
    throw new CliError(
      "account_changed",
      `Your account is ${toHex(pinned)}, not ${toHex(named)}`,
      `Only if the user tells you that their wallet now shows ${toHex(named)} for you, run \`outis sync --account ${toHex(named)}\``,
    );
  }
  if (pinned !== undefined) await checkAgentClass(ctx, pinned);
  else if (named !== undefined) await checkAgentClass(ctx, named, true);
  const key = await ensureKey(name);
  /** The request this command's flags make, for the metadata given. Its name is the one the metadata was made with, where it says. */
  const requestWith = (metadata: string): AgentRequest => ({
    v: open ? 4 : 3,
    ...(open && { open }),
    ...(approvals && { approvals }),
    chainId: toHex(chainId),
    pubkey: toHex(key.signer.pubkey),
    guid: toHex(key.guid),
    metadata,
    name: nameIn(metadata) ?? (options.name || "agent"),
    asks: options.asks,
    methods,
    messages,
    ...(limits && { limits }),
  });
  // `connect` asks anew; `connect --wait` waits for the request already made, if there is one
  let pending = options.wait ? await loadRequest(name) : undefined;
  // A wait that asks for something else than the request already made would print a link for one
  // thing and wait for another. It is refused: the bot asks anew with `connect` first.
  // The limits count too: a wait that names other limits would wait for a session with the ones first asked for.
  const made = pending?.request && { open: pending.request.open, asks: pending.request.asks, methods: pending.request.methods, messages: pending.request.messages, approvals: pending.request.approvals, limits: pending.request.limits };
  if (made && !asksNothing(asked) && JSON.stringify(asked) !== JSON.stringify(made)) {
    throw new CliError("usage", "`--wait` waits for the request already made, which asks for something else", "Run `outis connect` with what you need, without --wait, then `outis connect --wait`");
  }
  /**
   * The link for a request, read back as the wallet reads it. A link the wallet would refuse is never
   * printed. Where this command's flags made the request, that is a mistake in the flags.
   */
  const linkFor = (request: AgentRequest): string => {
    const link = agentRequestLink(ctx.network.keychainUrl, request);
    try {
      readAgentRequest(new URL(link).hash);
    } catch (error) {
      if (error instanceof InvalidAgentRequestError) throw new CliError("usage", error.message, "Check what you gave for --name, --method, --message, --approval, --limit, --fees and --for or --days, then run `outis connect` again");
      throw error;
    }
    return link;
  };
  if (!pending) {
    // something unique, so that a new session gets a new hash and a fresh budget
    // The block's time alone is the same for two requests made within one block (Neon's review of 2026-12-08, F8).
    const metadata = JSON.stringify({ agent: options.name || "agent", key: toHex(key.guid), at: Number(await ctx.now()), id: randomBytes(8).toString("hex") });
    const request = requestWith(metadata);
    // Checked before it is saved: a request the wallet would refuse leaves the pending one as it was.
    linkFor(request);
    pending = { metadata, fromBlock: await ctx.rpc.blockNumber(), request };
    await saveRequest(name, pending);
  }
  if (pending.request?.v !== 3 && pending.request?.v !== 4) throw new CliError("usage", "Legacy approval link. Run outis connect again without --wait.");
  const request = pending.request;
  const link = linkFor(request);
  // A short link that opens the same link, where the service gives one. The full link is printed too.
  const short = await shortLinkFor(ctx.network, link);
  const minutes = short && Math.floor(short.expiresIn / 60);
  const shown = short ? [short.url, `(a short link, good for ${minutes} minutes. The full link:)`, link] : [link];
  const shortFields = { shortLink: short?.url ?? null, shortLinkExpiresIn: short?.expiresIn ?? null };
  if (!options.wait) {
    out.result(
      { link, ...shortFields, fingerprint: fingerprint(key.guid), waiting: false },
      [
        "Ask the user to open this link and approve:",
        ...shown,
        `The keychain shows the code ${fingerprint(key.guid)}: it must match.`,
        // A link that asks for nothing registers no session, so only the account's address finishes it.
        asksNothing(request) ? "Then run `outis connect --wait --account <the address their wallet shows for you>`." : "Then run `outis connect --wait` (or `outis sync`).",
      ],
    );
    return;
  }
  if (!out.json) {
    process.stderr.write(`Ask the user to open this link and approve:\n${shown.join("\n")}\nThe keychain shows the code ${fingerprint(key.guid)}: it must match.\nWaiting…\n`);
  }
  // What the link printed above asks for is what is waited for: an account that is deployed where it
  // asks for nothing, a session otherwise. A request kept before 0.3.0 says nothing of what it asked
  // for, so its link is built from this command's flags, and so is the wait. Waiting for a session
  // after printing a link that asks for nothing never ended (the pentest of 2026-11-30, CLI F3).
  const connectsOnly = asksNothing(request);
  const account = named ?? pinned;
  const deadline = Date.now() + options.timeoutSeconds * 1000;
  for (;;) {
    // A session first: an older wallet registers one even for a link that asks for nothing.
    const found = await sync(ctx, options.account, { keep: false });
    if (found.length) {
      const newest = found[found.length - 1]!;
      out.result(
        // The caution is in the JSON too: a bot reads that, not the lines (the pentest of 2026-12-08, CLI F4).
        { link, fingerprint: fingerprint(key.guid), account: toHex(newest.account), session: toHex(newest.hash), access: isOpenAccess(newest.session.allowedMethods) ? "open" : "restricted", expiresAt: Number(newest.session.expiresAt), check: ACCOUNT_CHECK },
        [`Approved: session ${toHex(newest.hash)} on ${toHex(newest.account)}`, ACCOUNT_CHECK],
      );
      return;
    }
    if (connectsOnly && account !== undefined && await checkAgentClass(ctx, account, true)) {
      await saveAccount(name, account);
      await clearRequest(name);
      out.result(
        { link, fingerprint: fingerprint(key.guid), account: toHex(account), session: null },
        [
          `Connected: your account is ${toHex(account)}.`,
          "It can't do anything yet. When a task needs something, run `outis connect` with what it needs and send the user the link and the code.",
        ],
      );
      return;
    }
    if (Date.now() > deadline) {
      const next = connectsOnly && account === undefined
        ? "Ask the user for the address their wallet shows for you, then run `outis connect --wait --account <address>`"
        : "Run `outis connect --wait` again once they have";
      throw new CliError("no_session", "The user hasn't approved yet", next, { link });
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

/**
 * Looks for registrations of the pending request's session and keeps them. Returns the ones found
 * this time. The reader checks that each comes from an agent account and hashes to what it claims.
 * With `--account`, the user names the agent's account: it is kept, and sessions on any other account
 * go. Without it, only sessions on the account already kept count. `connect --wait` names the account
 * it waits on with `keep: false`, so that it is kept only once something is found there.
 */
export async function sync(ctx: Context, accountArg?: string, { keep = true }: { keep?: boolean } = {}): Promise<StoredSession[]> {
  const name = ctx.network.name;
  const named = accountArg === undefined ? undefined : parseAccount(accountArg);
  const account = named ?? (await loadAccount(name));
  if (keep && account !== undefined) await checkAgentClass(ctx, account);
  if (named !== undefined && keep) {
    if (named !== (await loadAccount(name))) await saveAccount(name, named);
    const known = await loadSessions(name);
    const kept = known.filter((k) => k.account === named);
    if (kept.length !== known.length) await saveSessions(name, kept);
  }
  const pending = await loadRequest(name);
  const key = await ensureKey(name);
  if (!pending || (pending.request?.v !== 3 && pending.request?.v !== 4)) return [];
  const found = await findRegisteredSessions(ctx.rpc, {
    sessionKeyGuid: key.guid,
    metadata: pending.metadata,
    chainId: await ctx.chainId(),
    fromBlock: pending.fromBlock,
  });
  // An agent has one account. Anyone can register a session for this key on an account of their own,
  // and a registration found on another account than the one already in use is never taken on its
  // word: the user says which address their wallet shows.
  const open = pending.request.v === 4 && pending.request.open === true;
  const chosen = found.filter((f) => (account === undefined || f.account === account) &&
    f.session.policyVersion === 2 && isOpenAccess(f.session.allowedMethods) === open);
  if (chosen.length === 0) return [];
  const known = await loadSessions(name);
  const accounts = [...new Set([...known.map((k) => k.account), ...chosen.map((f) => f.account)])];
  if (accounts.length > 1 && account === undefined) {
    throw new CliError(
      "ambiguous_account",
      "Sessions for this key are on more than one account, and only the user's wallet says which is theirs",
      "Ask the user for the address their wallet shows for this agent, then run `outis sync --account <address>`. Don't use or fund any of them before",
      { accounts: accounts.map(toHex) },
    );
  }
  const added = chosen
    .filter((f) => !known.some((k) => k.hash === f.hash && k.account === f.account))
    .map((f) => ({ account: f.account, hash: f.hash, session: f.session, block: f.blockNumber ?? pending.fromBlock }));
  // With the account known, sessions kept on any other account go: they were never the user's.
  const kept = account === undefined ? known : known.filter((k) => k.account === account);
  if (added.length || kept.length !== known.length) await saveSessions(name, [...kept, ...added]);
  // The account they are all on, kept for when none is left that hasn't ended.
  const on = account ?? accounts[0]!;
  if (on !== (await loadAccount(name))) await saveAccount(name, on);
  await clearRequest(name);
  return added;
}

export async function syncCommand(ctx: Context, out: Printer, account?: string): Promise<void> {
  const before = await loadAccount(ctx.network.name);
  const added = await sync(ctx, account);
  const kept = await loadAccount(ctx.network.name);
  // An account taken from what the node found, which the user never named: only their wallet says
  // it is theirs, so the bot is told to ask, as `connect --wait` tells it.
  const unnamed = account === undefined && before === undefined && kept !== undefined;
  out.result(
    {
      account: kept === undefined ? null : toHex(kept),
      added: added.map((s) => ({ account: toHex(s.account), session: toHex(s.hash), expiresAt: Number(s.session.expiresAt) })),
    },
    [
      ...(added.length ? added.map((s) => `found session ${toHex(s.hash)} on ${toHex(s.account)}`) : ["nothing new"]),
      ...(unnamed ? ["Ask the user to check that this account is the address their wallet shows for you, before it is used or funded."] : []),
    ],
  );
}

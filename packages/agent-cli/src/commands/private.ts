import { STRK, formatAmount, parseAmount, selector, toHex, type Call, type Token } from "@outis-wallet/agent/core";
import { isProverUrl, openViewingKey, sessionPoolSigner, sessionProofs, viewingPublicKey, type PoolCall, type PoolTransactionDetails } from "@outis-wallet/agent";
import { ProvingServiceProofProvider, createPrivateTransfers } from "@starkware-libs/starknet-privacy-sdk";
import { PrivacyPoolABI } from "@starkware-libs/starknet-privacy-sdk/abi";
import { ContractDiscoveryProvider } from "@starkware-libs/starknet-privacy-sdk/discovery";
import { Contract, RpcProvider } from "starknet";
import { type Context, ownSessions, checkRegistration } from "../context.ts";
import { nodeHeaders } from "../nodeOrigin.ts";
import { CliError, type Printer } from "../output.ts";
import { PoolCheckError, checkAnswer, checkSigned, type Asked, type Signed } from "../poolCheck.ts";
import { newestFirst, loadKey, loadPoolAccess, savePoolAccess, type PoolAccess, type StoredSession } from "../store.ts";
import { FEE_BUDGET_NEXT, act, checkBeforeSending } from "./act.ts";
import { resolveToken, tokensOf } from "./read.ts";

// The account's private side: its balance in the STRK20 privacy pool its session names, and the
// actions that move it. A private action is built and proven off chain (StarkWare's SDK and a prover),
// authorized by the session key, and then sent to the pool by the account itself in a session
// transaction, as any other call the session allows.
//
// Inside the pool a session has no limit of its own: it can send or withdraw the whole private
// balance. What can enter the pool from the account's public balance is the allowance the user gave
// the pool. Because the account sends its own actions, what the pool takes in that transaction (a
// deposit and the pool fee) counts against balance limits only in legacy sessions.
//
// The viewing key is the user's to hand over (`private setup`), and the account is the user's to
// register in the pool. This never registers it: whoever registers an account chooses its viewing key
// for good.
//
// The prover is the user's to name as well. It comes sealed in the pool code with the viewing key, and
// from nowhere else: a prover is sent the viewing key, which can never be changed, so one named by an
// environment variable or a command line could be anyone's.
//
// What the session key signs, and what the account then sends, is checked against what the command
// asked for (poolCheck.ts). Once an action is signed and with the prover it can be applied without
// this CLI, by anyone who has its proof, for as long as the notes it spends are unspent and the
// session lasts. So everything that can refuse is checked before signing, and a failure after it says so.

/** How old the block a proof was made against has to be before the pool's transaction is accepted. */
const PROOF_BLOCK_AGE = 10n;
/** How long to wait for that, at most: ten blocks take well under a minute. */
const PROOF_BLOCK_WAIT_MS = 5 * 60_000;
const APPLY_ACTIONS = selector("apply_actions");
const MAX_ADDRESS = (1n << 251n) - 1n;

type Note = { amount: bigint | string };
type Proven = { callAndProof: { call: { contractAddress: string; entrypoint: string; calldata: string[] }; proof: { data: string; proofFacts: string[] } } };
type TokenBuilder = {
  deposit(...inputs: { amount: bigint }[]): TokenBuilder;
  transfer(...outputs: { recipient: string; amount: bigint }[]): TokenBuilder;
  withdraw(...outputs: { recipient: string; amount: bigint }[]): TokenBuilder;
  surplusTo(recipient: string, withdraw?: boolean): TokenBuilder;
  execute(): Promise<Proven>;
};
type Transfers = {
  build(options?: Record<string, unknown>): { with(token: string): TokenBuilder };
  discoverNotes(): Promise<{ notes: Map<string, Note[]> }>;
};
type PoolSigner = { signTransaction(calls: PoolCall[], details: PoolTransactionDetails): Promise<string[]> };

/**
 * The session the private commands act in: the newest unexpired one that names a pool. Not simply the
 * newest session, which may be an ordinary one approved after it.
 */
async function poolSession(ctx: Context): Promise<StoredSession> {
  // On the bot's own account, the one every other command reads and spends from (requireAccount). A
  // session kept on another account is never acted in (the pentest of 2026-11-30, CLI F2).
  const sessions = await ownSessions(ctx);
  if (sessions.length === 0) throw new CliError("no_session", "No session yet", "Run `outis connect` and have the user approve it");
  const now = await ctx.now();
  const current = sessions.filter(s => s.session.policyVersion === 2);
  if (!current.length) throw new CliError("session_expired", "Legacy session. Request fresh approval for private actions.");
  const live = current.filter(s => s.session.expiresAt >= now);
  if (live.length === 0) throw new CliError("session_expired", "Every session has expired", "Run `outis connect` for a new one");
  const withPool = newestFirst(live).find((s) => s.session.pool !== 0n);
  if (!withPool) throw new CliError("no_pool", "No session here can act in a privacy pool", "Ask the user for a session that can");
  await checkRegistration(ctx, withPool);
  return withPool;
}

async function u256(ctx: Context, to: bigint, entrypoint: string, calldata: bigint[]): Promise<bigint> {
  const [low = 0n, high = 0n] = await ctx.rpc.call(to, selector(entrypoint), calldata);
  return low + (high << 128n);
}

/** What the pool may still take from the account's public balance of `token`: the allowance the user gave it. */
const allowanceLeft = (ctx: Context, stored: StoredSession, token: Token) => u256(ctx, token.address, "allowance", [stored.account, stored.session.pool]);

/** The pool's fee for applying an action, in fri, taken from whoever sends it. */
async function poolFee(ctx: Context, pool: bigint): Promise<bigint> {
  const [fee = 0n] = await ctx.rpc.call(pool, selector("get_fee_amount"), []);
  return fee;
}

/** The public part of the viewing key the account registered in the pool, 0 if it hasn't. */
async function registeredKey(ctx: Context, stored: StoredSession): Promise<bigint> {
  const [key = 0n] = await ctx.rpc.call(stored.session.pool, selector("get_public_key"), [stored.account]);
  return key;
}

/** An address given on the command line: hex, not zero, and one an account can have. */
function addressOf(text: string): bigint {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(text)) throw new CliError("usage", `"${text}" isn't an address`);
  const address = BigInt(text);
  if (address === 0n || address > MAX_ADDRESS) throw new CliError("usage", `"${text}" isn't an address`);
  return address;
}

/** Text from the SDK or a prover, without the viewing key in any spelling. */
function scrub(text: string, viewingKey: bigint): string {
  const hex = viewingKey.toString(16);
  return text.replace(new RegExp(`(0x)?0*${hex}`, "gi"), "[viewing key]").replaceAll(viewingKey.toString(), "[viewing key]");
}

/**
 * `outis private setup <code>`: takes the account's viewing key from the code the user pasted, and
 * keeps it. Only a key whose public part is the one the account registered in the pool is kept: anyone
 * can seal any key to this session's public key, so the code proves nothing by opening.
 */
export async function setup(ctx: Context, out: Printer, args: string[]): Promise<void> {
  const [code] = args;
  if (!code) throw new CliError("usage", "Usage: outis private setup <code>", "The code is the one the user's wallet shows for this agent's pool");
  const stored = await poolSession(ctx);
  const key = (await loadKey(ctx.network.name))!;
  const { account, session } = stored;
  let access: PoolAccess;
  try {
    access = await openViewingKey(code.trim(), { key, context: { chainId: await ctx.chainId(), account, pool: session.pool } });
  } catch (error) {
    throw new CliError("usage", error instanceof Error ? error.message : String(error), "Ask the user for the code their wallet shows for this agent");
  }
  const registered = await registeredKey(ctx, stored);
  if (registered === 0n) {
    throw new CliError("pool_not_set_up", "The account isn't registered in the pool yet", "Ask the user to set the pool up for this agent in their wallet, then try again");
  }
  if (viewingPublicKey(access.viewingKey) !== registered) {
    throw new CliError("usage", "This code's key isn't the one the account registered in the pool", "Ask the user for the code their wallet shows for this agent");
  }
  await savePoolAccess(ctx.network.name, account, session.pool, access);
  out.result({ account: toHex(account), pool: toHex(session.pool) }, [`Ready: ${toHex(account)} can act in the pool ${toHex(session.pool)}`]);
}

/**
 * The viewing key kept for the account, with its prover, checked again against the pool's record: a
 * key that isn't the registered one is never used, whenever it was kept.
 */
async function poolAccessOf(ctx: Context, stored: StoredSession): Promise<PoolAccess> {
  const { account, session } = stored;
  const access = await loadPoolAccess(ctx.network.name, account, session.pool);
  if (access === undefined || !isProverUrl(access.prover)) {
    throw new CliError("pool_not_set_up", "No viewing key for the pool yet", "Ask the user for the pool code their wallet shows for this agent, then run `outis private setup <code>`");
  }
  const registered = await registeredKey(ctx, stored);
  if (registered === 0n) throw new CliError("pool_not_set_up", "The account isn't registered in the pool", "Ask the user to set the pool up for this agent in their wallet");
  if (viewingPublicKey(access.viewingKey) !== registered) {
    throw new CliError("pool_not_set_up", "The viewing key kept here isn't the one the account registered in the pool", "Ask the user for the pool code again, then run `outis private setup <code>`");
  }
  return access;
}

/** The SDK's client for the account in its pool, reading the pool through the node. `signer` signs its actions, and `prover` proves them. */
function transfersOf(ctx: Context, stored: StoredSession, chainId: bigint, viewingKey: bigint, signer: PoolSigner, prover: string): Transfers {
  // The SDK prints channel keys and actions when this is set.
  delete process.env.SDK_DEBUG;
  const { account, session } = stored;
  const node = new RpcProvider({ nodeUrl: ctx.network.rpcUrl, headers: nodeHeaders(ctx.network) });
  const contract = new Contract({ abi: PrivacyPoolABI, address: toHex(session.pool), providerOrAccount: node }).typedv2(PrivacyPoolABI);
  return createPrivateTransfers({
    account: { address: toHex(account), signer },
    viewingKeyProvider: { getViewingKey: async () => viewingKey },
    // Proving takes a while; the SDK's default gives up after thirty seconds.
    provingProvider: new ProvingServiceProofProvider(prover, toHex(chainId) as never, { requestTimeoutMs: 20 * 60_000 }),
    discoveryProvider: new ContractDiscoveryProvider(contract as never),
    poolContractAddress: toHex(session.pool),
  } as never) as unknown as Transfers;
}

const neverSigns: PoolSigner = {
  async signTransaction() {
    throw new Error("Nothing is signed to read a balance");
  },
};

/** `outis private status`: whether the account can act in its pool, what it holds there, and what it may still deposit. */
export async function privateStatus(ctx: Context, out: Printer): Promise<void> {
  const stored = await poolSession(ctx);
  const { account, session } = stored;
  const registered = await registeredKey(ctx, stored);
  const viewingKey = (await loadPoolAccess(ctx.network.name, account, session.pool))?.viewingKey;
  const ready = viewingKey !== undefined && registered !== 0n && viewingPublicKey(viewingKey) === registered;
  const fee = await poolFee(ctx, session.pool);
  // Reading the private balance needs the viewing key and the node, and no prover: none is contacted.
  const notes = ready ? (await transfersOf(ctx, stored, await ctx.chainId(), viewingKey, neverSigns, "http://127.0.0.1:9/").discoverNotes()).notes : undefined;
  // The tokens the session limits, STRK, and whatever the account turns out to hold privately
  const addresses = new Set([STRK.address, ...session.spendingLimits.map((limit) => limit.token), ...[...(notes?.keys() ?? [])].map((token) => BigInt(token))]);
  const tokens = await tokensOf(ctx, [...addresses]);
  const held = (token: Token) => notes && [...notes].filter(([address]) => BigInt(address) === token.address).flatMap(([, list]) => list).reduce((total, note) => total + BigInt(note.amount), 0n);
  const rows = await Promise.all(tokens.map(async (token) => ({ token, allowance: await allowanceLeft(ctx, stored, token), held: held(token) })));
  let canSend = true;
  try {
    sessionProofs(session, [{ to: session.pool, selector: APPLY_ACTIONS, calldata: [] }]);
  } catch {
    canSend = false;
  }
  const amount = (value: bigint, token: Token) => formatAmount(value, token.decimals, token.decimals);
  out.result(
    {
      account: toHex(account),
      session: toHex(stored.hash),
      pool: toHex(session.pool),
      registered: registered !== 0n,
      ready,
      canSend,
      poolFee: formatAmount(fee, 18, 18),
      tokens: rows.map(({ token, allowance, held: value }) => ({
        token: toHex(token.address),
        symbol: token.symbol,
        private: value === undefined ? null : amount(value, token),
        mayDeposit: amount(allowance, token),
      })),
    },
    [
      `pool     ${toHex(session.pool)}, in the session ${toHex(stored.hash)}`,
      registered === 0n
        ? "not registered: the user sets the pool up for this agent in their wallet"
        : ready
          ? "ready"
          : "registered, no viewing key here: ask the user for the pool code, then `outis private setup <code>`",
      ...(canSend ? [] : ["the session doesn't allow sending the pool's actions (apply_actions)"]),
      ...rows.map(({ token, allowance, held: value }) => `${token.symbol.padEnd(6)} ${value === undefined ? "?" : formatAmount(value, token.decimals)} private, the pool may take ${formatAmount(allowance, token.decimals)} more`),
      `the pool's fee is ${formatAmount(fee, 18)} STRK an action, from the STRK it may take`,
      "nothing limits a private send or withdrawal but the private balance: only on the user's own word",
    ],
  );
}

function amountOf(text: string | undefined, token: Token): bigint {
  const amount = text === undefined ? undefined : parseAmount(text, token.decimals);
  if (amount === undefined || amount <= 0n) throw new CliError("usage", `"${text}" isn't an amount of ${token.symbol}`);
  return amount;
}

/** An action that was signed and is with the prover, and that this CLI did not send: it can still be applied. */
function signedNotSent(reason: string, cause?: string): CliError {
  return new CliError(
    "signed_not_sent",
    `${reason}. The action was signed and given to the prover, and it was not sent from here. Whoever has its proof can still have it applied, until the notes it spends are spent or the session ends`,
    "Tell the user. Run `outis private status` before trying again: trying again may do it twice",
    cause ? { cause } : undefined,
  );
}

/**
 * Builds and proves one private action, then sends it to the pool from the account in a session
 * transaction. Everything that can refuse is checked before the session key signs.
 */
async function privateAction(ctx: Context, out: Printer, asked: Asked, token: Token, build: (builder: TokenBuilder, self: string) => TokenBuilder): Promise<void> {
  const stored = await poolSession(ctx);
  const { account, session } = stored;
  const access = await poolAccessOf(ctx, stored);
  const { viewingKey, prover } = access;
  const chainId = await ctx.chainId();
  const key = (await loadKey(ctx.network.name))!;

  // What the pool will take from the account when the action is applied: its fee in STRK, and a deposit.
  const fee = await poolFee(ctx, session.pool);
  const deposit = asked.kind === "deposit" ? asked.amount : 0n;
  const needed = new Map<bigint, { token: Token; amount: bigint }>();
  if (fee > 0n) needed.set(STRK.address, { token: STRK, amount: fee });
  if (deposit > 0n) needed.set(token.address, { token, amount: deposit + (needed.get(token.address)?.amount ?? 0n) });
  for (const { token: taken, amount } of needed.values()) {
    const left = await allowanceLeft(ctx, stored, taken);
    if (left < amount) {
      throw new CliError("over_allowance", `Over what the user allowed the pool to take of ${taken.symbol}`, "Ask the user to allow the pool more in their wallet", {
        token: toHex(taken.address),
        symbol: taken.symbol,
        left: formatAmount(left, taken.decimals, taken.decimals),
        needed: formatAmount(amount, taken.decimals, taken.decimals),
      });
    }
  }
  // The session has to be able to send the pool's call, for an hour yet, within its limits and budget.
  // The account sends it itself, so what the pool takes counts against its spending limits.
  const skeleton: Call = { to: session.pool, selector: APPLY_ACTIONS, calldata: [] };
  await checkBeforeSending(ctx, stored, [skeleton], [...needed.values()]);
  // A pool action's network fee isn't known until its proof is made. The last one's is the best
  // guess there is, so the fee budget and the account's STRK have to cover that much before signing.
  if (access.lastFee !== undefined) {
    const [start = 0n, low = 0n, high = 0n] = await ctx.rpc.call(account, selector("get_session_fees"), [stored.hash]);
    const limit = session.feeLimit;
    const now = await ctx.now();
    const spent = start === 0n || (limit.period !== 0n && now - start >= limit.period) ? 0n : low + (high << 128n);
    if (limit.amount - spent < access.lastFee) {
      throw new CliError("over_budget", "The session's fee budget won't cover a private action", FEE_BUDGET_NEXT, { needed: formatAmount(access.lastFee, 18, 18), feesLeft: formatAmount(limit.amount > spent ? limit.amount - spent : 0n, 18, 18) });
    }
    const strk = await u256(ctx, STRK.address, "balance_of", [account]);
    if (strk < access.lastFee + (needed.get(STRK.address)?.amount ?? 0n)) {
      throw new CliError("out_of_gas", "Not enough STRK for a private action's fee", "Ask the user to top the account up", { account: toHex(account), balance: formatAmount(strk, 18, 18), needed: formatAmount(access.lastFee, 18, 18) });
    }
  }

  // From here the session key signs. It signs only what the command asked for.
  const inner = sessionPoolSigner({ session, chainId, account, key, viewingKey });
  let signed: Signed | undefined;
  const signer: PoolSigner = {
    async signTransaction(calls, details) {
      const [call] = calls;
      if (calls.length !== 1 || !call) throw new PoolCheckError("The action to sign isn't one call");
      const checked = checkSigned(call.calldata.map((felt) => BigInt(felt)), asked, viewingKey);
      const signature = await inner.signTransaction(calls, details);
      signed = checked;
      return signature;
    },
  };
  const transfers = transfersOf(ctx, stored, chainId, viewingKey, signer, prover);

  let proven: Proven;
  try {
    // Never registers the account (autoRegister): that is the user's to do, with their own key. Notes
    // are taken largest first until the amount is covered, not all of them: someone could send the
    // account many small notes to make every action large.
    const builder = transfers.build({ autoRegister: false, autoSetup: true, autoSelectNotes: true, autoDiscover: { notes: "refresh", channels: "refresh" } });
    proven = await build(builder.with(toHex(token.address)), toHex(account)).execute();
  } catch (error) {
    if (error instanceof PoolCheckError) throw new CliError("reverted", `${error.message}. Nothing was signed`);
    const text = scrub(error instanceof Error ? error.message : String(error), viewingKey);
    // A prover's own words are not repeated, only the pool's name for a refusal where it gives one.
    const named = text.match(/\('([A-Z][A-Z0-9_]{2,40})'\)/)?.[1];
    if (signed) {
      if (named === "INVALID_SIGNATURE") {
        throw new CliError("session_expired", "The account refused the session's signature for the pool", "The session may be revoked or expired: run `outis status`, or `outis connect` for a new one");
      }
      throw signedNotSent(`The private action could not be proven${named ? ` (${named})` : ""}`);
    }
    throw new CliError("reverted", `The private action could not be built: ${text.replace(/\s+/g, " ").slice(0, 300)}`);
  }
  if (!signed) throw new CliError("reverted", "The SDK answered without asking for a signature");

  const { call, proof } = proven.callAndProof;
  const calldata = call.calldata.map((felt) => BigInt(felt));
  let screened: boolean;
  try {
    if (BigInt(call.contractAddress) !== session.pool || selector(call.entrypoint) !== APPLY_ACTIONS) throw new PoolCheckError("The prover's answer isn't the pool's apply_actions");
    ({ screened } = checkAnswer(calldata, asked, signed));
  } catch (error) {
    if (error instanceof PoolCheckError) throw signedNotSent(error.message);
    throw error;
  }
  // The pool takes a deposit only with a screening, and only a prover that screens attaches one.
  if (deposit > 0n && !screened) {
    throw signedNotSent("This prover doesn't screen deposits, so the pool won't take this one", "not_screened");
  }
  const facts = proof.proofFacts.map((fact) => BigInt(fact));
  const baseBlock = facts[4];
  const head = BigInt(await ctx.rpc.blockNumber());
  // The proof's block is the prover's word: one the chain hasn't reached is no block to wait for.
  if (baseBlock === undefined || baseBlock > head) throw signedNotSent("The prover answered with a proof for a block the chain hasn't reached");
  // The chain takes the transaction once the proof's block is old enough for its hash to be read.
  const deadline = Date.now() + PROOF_BLOCK_WAIT_MS;
  while (BigInt(await ctx.rpc.blockNumber()) < baseBlock + PROOF_BLOCK_AGE) {
    if (Date.now() > deadline) throw signedNotSent("The chain didn't get far enough past the proof's block in time");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  const summary =
    asked.kind === "deposit"
      ? `deposited ${formatAmount(asked.amount, token.decimals)} ${token.symbol} into the pool`
      : asked.kind === "send"
        ? `sent ${formatAmount(asked.amount, token.decimals)} ${token.symbol} privately to ${toHex(asked.recipient)}`
        : `withdrew ${formatAmount(asked.amount, token.decimals)} ${token.symbol} from the pool to ${toHex(asked.recipient)}`;
  try {
    const { feeMax } = await act(ctx, out, [{ ...skeleton, calldata }], [...needed.values()], summary, { proof: { data: proof.data, facts }, stored });
    await savePoolAccess(ctx.network.name, account, session.pool, { viewingKey, prover, lastFee: feeMax });
  } catch (error) {
    if (error instanceof CliError) throw signedNotSent(error.message, error.code);
    throw signedNotSent("The transaction could not be sent");
  }
}

/** `outis private deposit <amount> <token>`: from the account's public balance into its private one. */
export async function deposit(ctx: Context, out: Printer, args: string[]): Promise<void> {
  const [amountText, tokenArg] = args;
  if (!tokenArg) throw new CliError("usage", "Usage: outis private deposit <amount> <token>");
  const token = await resolveToken(ctx, tokenArg);
  const amount = amountOf(amountText, token);
  const { account } = await poolSession(ctx);
  await privateAction(ctx, out, { kind: "deposit", account, token: token.address, amount, recipient: account }, token, (builder) => builder.deposit({ amount }));
}

/** `outis private send <amount> <token> <recipient>`: to another account's private balance. It has to be registered in the pool. */
export async function privateSend(ctx: Context, out: Printer, args: string[]): Promise<void> {
  const [amountText, tokenArg, recipientArg] = args;
  if (!tokenArg || !recipientArg) throw new CliError("usage", "Usage: outis private send <amount> <token> <recipient>");
  const token = await resolveToken(ctx, tokenArg);
  const amount = amountOf(amountText, token);
  const recipient = addressOf(recipientArg);
  const { account } = await poolSession(ctx);
  await privateAction(
    ctx,
    out,
    { kind: "send", account, token: token.address, amount, recipient },
    token,
    // What is left of the notes used comes back to the account as a private note
    (builder, self) => builder.transfer({ recipient: toHex(recipient), amount }).surplusTo(self, false),
  );
}

/** `outis private withdraw <amount> <token> [recipient]`: out of the pool, to the account's own public balance unless another address is named. */
export async function withdraw(ctx: Context, out: Printer, args: string[]): Promise<void> {
  const [amountText, tokenArg, recipientArg] = args;
  if (!tokenArg) throw new CliError("usage", "Usage: outis private withdraw <amount> <token> [recipient]");
  const token = await resolveToken(ctx, tokenArg);
  const amount = amountOf(amountText, token);
  const { account } = await poolSession(ctx);
  const recipient = recipientArg ? addressOf(recipientArg) : account;
  await privateAction(
    ctx,
    out,
    { kind: "withdraw", account, token: token.address, amount, recipient },
    token,
    (builder, self) => builder.withdraw({ recipient: toHex(recipient), amount }).surplusTo(self, false),
  );
}

export async function privateCommand(ctx: Context, out: Printer, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "setup":
      return setup(ctx, out, rest);
    case "status":
      return privateStatus(ctx, out);
    case "deposit":
      return deposit(ctx, out, rest);
    case "send":
      return privateSend(ctx, out, rest);
    case "withdraw":
      return withdraw(ctx, out, rest);
    default:
      throw new CliError("usage", "Usage: outis private <setup|status|deposit|send|withdraw>", "Run `outis help`");
  }
}

import { readFile } from "node:fs/promises";
import {
  RpcError,
  STRK,
  TransactionRevertedError,
  balanceOf,
  formatAmount,
  parseAmount,
  selector,
  toHex,
  transferCall,
  type Call,
  type Token,
} from "@outis-wallet/agent/core";
import { validBoundedApproval, isOpenAccess, UNSUPPORTED_SESSION_METHODS, MethodNotAllowedError, prepareSessionInvoke, sessionProofs, submitSessionInvoke } from "@outis-wallet/agent";
import type { TransactionProof } from "@outis-wallet/agent/core";
import { parseCalldata } from "../calldata.ts";
import { type Context, selectSession, checkRegistration } from "../context.ts";
import { CliError, type Printer } from "../output.ts";
import { loadKey, loadUnconfirmed, saveUnconfirmed, takeSendLock, type StoredSession, type Unconfirmed } from "../store.ts";
import { parseApproval } from "./approval.ts";
import { remaining, resolveToken } from "./read.ts";

export { parseCalldata } from "../calldata.ts";

// Sending transactions in the session. Everything that can be checked before sending is: the method is
// allowed, the session has an hour left, the spending and fee budgets cover it, the account holds the
// STRK. What the contract refuses anyway comes back as the same error codes.

const HOUR = 3600n;

/** What to do once the fee budget is used up. A total never resets, so only `outis budget` says whether waiting helps. */
export const FEE_BUDGET_NEXT = "Run `outis budget`. Where it shows no reset, the budget is a total: ask the user for a new session with `outis connect`";

/** Maps a contract's refusal (from an estimate or a receipt) to the CLI's error codes. */
function explain(reason: string): CliError {
  if (reason.includes("session/transfer-failed")) return new CliError("reverted", "The token transfer did not return true. Execution reverted.");
  if (/session\/(invalid-transfer|unsupported-transfer)/.test(reason)) return new CliError("method_not_allowed", "Use transfer with an address and a u256 amount.");
  if (reason.includes("session/existing-allowance")) return new CliError("reverted", "This spender already has an allowance. The owner must review it before a bounded call.");
  if (/session\/(revoke-failed|residual-allowance)/.test(reason)) return new CliError("reverted", "The token did not clear its allowance. The bounded call reverted.");
  if (/session\/(approve-failed|bad-allowance)/.test(reason)) return new CliError("reverted", "The token did not grant the exact requested allowance.");
  if (reason.includes("session/approval-budget")) return new CliError("over_budget", "The bounded call needs a sufficient lifetime token budget.");
  if (/session\/(approval-batch|approval-hash|invalid-approval|invalid-token|invalid-spender|invalid-grant|approval-not-allowed)/.test(reason)) {
    return new CliError("method_not_allowed", "The account refused this approval. Check the exact standalone action and amount against the approved request.");
  }
  if (reason.includes("session/not-registered")) return new CliError("session_expired", "The session is no longer registered.");
  if (reason.includes("session/spending-limit")) return new CliError("over_budget", "Over the session's spending limit", "Run `outis budget`, or ask the user for more");
  if (reason.includes("session/fee-limit")) return new CliError("over_budget", "Over the session's fee budget", FEE_BUDGET_NEXT);
  if (reason.includes("session/no-transactions")) return new CliError("method_not_allowed", "This session can't send transactions", "Ask the user for a session with a fee budget: `outis connect`");
  if (reason.includes("session/expiring") || reason.includes("session/expired")) return new CliError("session_expired", "The session expires within the hour", "Run `outis connect` for a new one");
  if (reason.includes("session/revoked")) return new CliError("session_expired", "The user revoked the session", "Run `outis connect` for a new one");
  if (reason.includes("session/invalid-call")) return new CliError("method_not_allowed", "The session doesn't allow that call", "Ask the user for a session that does: `outis connect`");
  if (/balance|exceed|insufficient/i.test(reason)) return new CliError("out_of_gas", "Not enough STRK for the fee", "Ask the user to top the account up");
  return new CliError("reverted", reason.slice(0, 500));
}

function reasonOf(error: unknown): string | undefined {
  if (error instanceof TransactionRevertedError) return error.receipt.revert_reason ?? "reverted";
  if (error instanceof RpcError) return `${error.message} ${JSON.stringify(error.data ?? "")}`;
  return undefined;
}

export function unsupportedOpenMethod(): CliError {
  return new CliError("method_not_allowed", "Open access still blocks self-calls, raw approvals, invalid grants, operator permissions and unsupported transfers.",
    "Use a standalone --approval for a bounded operation or send for a standard ERC-20 transfer.");
}

async function spendingLeft(ctx: Context, stored: StoredSession, token: bigint, now: bigint) {
  const limit = stored.session.spendingLimits.find((l) => l.token === token);
  if (!limit) return undefined;
  const [periodStart = 0n, low = 0n, high = 0n] = await ctx.rpc.call(stored.account, selector("get_session_spending"), [stored.hash, token]);
  return remaining(limit, { periodStart, spent: low + (high << 128n) }, now);
}

/** Shared by direct execution and outside signing. Only execution on chain reserves quota. */
export async function checkQuota(ctx: Context, stored: StoredSession, calls: Call[], now: bigint): Promise<void> {
  if (stored.session.policyVersion !== 2) throw new CliError("session_expired", "Request a fresh approval");
  const charges = new Map<bigint, bigint>();
  for (const call of calls) {
    if (call.to === stored.account) throw new CliError("method_not_allowed", "Sessions cannot call their own account");
    const grant = call.to === 0n;
    if (!grant && call.selector !== selector("transfer")) {
      if ([...UNSUPPORTED_SESSION_METHODS].some(name => selector(name) === call.selector)) throw new CliError("method_not_allowed", "Unsupported session method");
      continue;
    }
    const data = call.calldata;
    const token = grant ? data[1]! : call.to;
    const low = data[grant ? 2 : 1]!;
    const high = data[grant ? 3 : 2]!;
    if ((grant ? calls.length !== 1 || data.length < 7 : data.length !== 3) || [low, high].some(v => v < 0n || v >= 1n << 128n)) {
      throw new CliError("usage", "Use a standalone bounded call or an ERC-20 transfer with recipient and two u128 limbs");
    }
    if (grant && !validBoundedApproval(call, stored.account)) {
      throw new CliError("method_not_allowed", "Invalid bounded approval. Use a single --approval with an external token and spender.");
    }
    charges.set(token, (charges.get(token) ?? 0n) + low + (high << 128n));
  }
  for (const [token, amount] of charges) {
    const left = await spendingLeft(ctx, stored, token, now);
    if (!left || !stored.session.spendingLimits.some(l => l.token === token && l.amount > 0n) || amount > left.left) throw new CliError("over_budget", `Approval & Send Limit exceeded for ${toHex(token)}`);
  }
  const grant = calls[0];
  if (grant?.to === 0n) {
    const allowance = await ctx.rpc.call(grant.calldata[1]!, selector("allowance"), [stored.account, grant.calldata[4]!]);
    if (allowance.length !== 2 || allowance.some(v => v !== 0n)) throw explain("session/existing-allowance");
  }
}

async function feesLeft(ctx: Context, stored: StoredSession, now: bigint) {
  const [periodStart = 0n, low = 0n, high = 0n] = await ctx.rpc.call(stored.account, selector("get_session_fees"), [stored.hash]);
  return remaining(stored.session.feeLimit, { periodStart, spent: low + (high << 128n) }, now);
}

const strkAmount = (amount: bigint) => formatAmount(amount, 18, 18);

/**
 * What can be checked before a transaction of the session is built: the session has an hour left and
 * a fee budget, it allows the calls, its spending limits cover what they send out, and the account
 * holds it. Throws the first that fails. A private action runs this before anything is signed.
 */
export async function checkBeforeSending(ctx: Context, stored: StoredSession, calls: Call[], outgoing: { token: Token; amount: bigint }[]): Promise<void> {
  const now = await ctx.now();
  try {
    sessionProofs(stored.session, calls, stored.account);
  } catch (error) {
    if (error instanceof MethodNotAllowedError) {
      if (isOpenAccess(stored.session.allowedMethods)) throw unsupportedOpenMethod();
      throw explain("session/invalid-call");
    }
    throw error;
  }
  if (stored.session.expiresAt < now + HOUR) throw explain("session/expiring");
  if (stored.session.feeLimit.amount === 0n) throw explain("session/no-transactions");
  await checkQuota(ctx, stored, calls, now);
  const scoped = calls.some((c) => c.to === 0n);
  for (const { token, amount } of outgoing) {
    // A scoped grant is a cap. Simulation checks the actual debit, even for partial fills.
    if (scoped) continue;
    const held = await balanceOf(ctx.rpc, token, stored.account);
    if (held < amount) {
      throw new CliError("out_of_gas", `The account doesn't hold that much ${token.symbol}`, "Ask the user to top the account up", {
        account: toHex(stored.account), token: toHex(token.address), symbol: token.symbol, balance: formatAmount(held, token.decimals, token.decimals),
      });
    }
  }
  const fees = await feesLeft(ctx, stored, now);
  if (fees.left === 0n) {
    throw new CliError("over_budget", "Over the session's fee budget", FEE_BUDGET_NEXT, { feesLeft: strkAmount(fees.left), resetsAt: fees.resetsAt === undefined ? null : Number(fees.resetsAt) });
  }
}

/** How long a transaction the node doesn't know is waited for before a new one may take its place. */
const UNCONFIRMED_MS = 10 * 60_000;

/**
 * The node's errors that say a transaction was refused before it was taken: its class or contract
 * isn't there, its nonce, its fee, its validation, its sender, its version, or the request itself is
 * malformed (the Starknet JSON-RPC spec's codes, and JSON-RPC's own -32600 to -32602).
 */
const REFUSALS = new Set([20, 28, 40, 41, 52, 53, 54, 55, 56, 57, 58, 60, 61, 62, -32600, -32601, -32602]);

/**
 * Whether the node itself refused a request, which means nothing was sent. Only an error known to say
 * so counts (REFUSALS). A lost or unreadable answer doesn't, nor an HTTP status, nor any other error:
 * an internal or server error may come after the transaction was passed on, "duplicate transaction"
 * (59) says it is already known, and a code this list doesn't name says nothing either way (Neon's
 * review and the pentest of 2026-12-08). After those, the transaction may have gone out.
 */
function refusedByNode(error: unknown): boolean {
  return error instanceof RpcError && !error.message.startsWith("RPC endpoint answered HTTP") && REFUSALS.has(error.code);
}

/** A transaction that was or may have been sent, whose result isn't known. Sending again could pay twice. */
function unconfirmed(hash: bigint, what: string): CliError {
  return new CliError(
    "sent_unconfirmed",
    what,
    `Run \`outis tx ${toHex(hash)} --wait\`. Send again only if it failed, or if the network still doesn't know it after ten minutes: sending again now may pay twice`,
    { transaction: toHex(hash) },
  );
}

/**
 * Before anything new is sent: what became of a transaction sent before whose result wasn't learned.
 * Only a refusal means "not sent". A send whose answer was lost left the bot with an error, and
 * running the command again built a second payment at the next nonce (the pentest of 2026-11-30, CLI
 * F5). The run is refused while that transaction may still be applied, and once more when it turns
 * out to have gone through, so that the bot looks before it sends again.
 *
 * A node that doesn't know the transaction hasn't refused it, however long ago it was sent. Until
 * 2026-12-08 it was taken for lost after ten minutes, and the next send went out at whatever nonce the
 * node then gave, so both could be applied (Codex's review of that day, R2-2). Now a transaction the
 * node still doesn't know after ten minutes may be replaced, never joined: this returns its nonce, and
 * the new transaction carries it, so the network applies one of the two at most.
 */
async function settleUnconfirmed(ctx: Context): Promise<Unconfirmed | undefined> {
  const name = ctx.network.name;
  const kept = await loadUnconfirmed(name);
  if (!kept) return undefined;
  const receipt = await ctx.rpc.receipt(kept.hash);
  if (receipt) {
    await saveUnconfirmed(name, undefined);
    if (receipt.execution_status === "REVERTED") return undefined;
    throw new CliError(
      "sent_unconfirmed",
      "Your last transaction went through after all",
      `It is ${toHex(kept.hash)}. Check what it did before you send anything again: running the same command again would do it twice`,
      { transaction: toHex(kept.hash) },
    );
  }
  const status = await ctx.rpc.transactionStatus(kept.hash);
  if (status?.finality_status === "REJECTED") {
    await saveUnconfirmed(name, undefined);
    return undefined;
  }
  if (status !== undefined) throw unconfirmed(kept.hash, "Your last transaction is still on its way");
  // The node doesn't know it. Its account's nonce says whether it can still be applied.
  if ((await ctx.rpc.nonce(kept.account)) > kept.nonce) {
    // Its place was taken, by itself or by another transaction. Either way it can't be applied later.
    await saveUnconfirmed(name, undefined);
    throw new CliError(
      "sent_unconfirmed",
      "Your last transaction's result isn't known, and it or another transaction has gone through in its place",
      `It is ${toHex(kept.hash)}. Check what happened with \`outis balance\` before you send anything again: running the same command again may do it twice`,
      { transaction: toHex(kept.hash) },
    );
  }
  // Given ten minutes to show up, by this machine's clock. A clock set back doesn't lengthen the wait.
  const age = Date.now() - kept.at;
  if (age >= 0 && age <= UNCONFIRMED_MS) throw unconfirmed(kept.hash, "Your last transaction may still be on its way");
  return kept;
}

/**
 * Sends `calls` in the session after the checks above; `outgoing` is what they send out, per token.
 * `proof` is the proof the transaction carries, for a call that applies a private action to its pool,
 * and `stored` pins the action to the session its proof was built for.
 */
export async function act(
  ctx: Context,
  out: Printer,
  calls: Call[],
  outgoing: { token: Token; amount: bigint }[],
  summary: string,
  options: { proof?: TransactionProof; stored?: StoredSession } = {},
): Promise<{ feeMax: bigint }> {
  const { proof } = options;
  // A private action has its own record of what was signed and not sent (private.ts, signedNotSent).
  const guarded = proof === undefined;
  // One send at a time, from before what was sent earlier is looked at until this one's result is known.
  const release = guarded ? await takeSendLock(ctx.network.name) : () => Promise.resolve();
  if (!release) throw new CliError("busy", "Another outis command is sending a transaction now", "Wait for it to finish, then run this again. Don't send the same thing twice");
  try {
    return await sendLocked(ctx, out, calls, outgoing, summary, options, guarded);
  } finally {
    await release();
  }
}

/** `act`, once it holds the send lock. */
async function sendLocked(
  ctx: Context,
  out: Printer,
  calls: Call[],
  outgoing: { token: Token; amount: bigint }[],
  summary: string,
  options: { proof?: TransactionProof; stored?: StoredSession },
  guarded: boolean,
): Promise<{ feeMax: bigint }> {
  const { proof } = options;
  // The nonce of an earlier transaction that may still be applied, which this one must then take.
  const earlier = guarded ? await settleUnconfirmed(ctx) : undefined;
  const key = (await loadKey(ctx.network.name))!;
  const preflight = async (stored: StoredSession) => {
    // Only on the account it was sent from. A bot whose account changed since shares no nonce with it.
    const takes = earlier?.account === stored.account ? earlier.nonce : undefined;
    await checkBeforeSending(ctx, stored, calls, outgoing);
    if (!options.stored) await checkRegistration(ctx, stored);
    const now = await ctx.now();

    const chainId = await ctx.chainId();
    let prepared;
    try {
      prepared = await prepareSessionInvoke(ctx.rpc, { chainId, sender: stored.account, session: stored.session, signer: key.signer, calls, proof, ...(takes !== undefined && { nonce: takes }) });
    } catch (error) {
      const reason = reasonOf(error);
      if (reason) throw explain(reason);
      throw error;
    }
    const fees = await feesLeft(ctx, stored, now);
    if (prepared.fee.max > fees.left) {
      throw new CliError("over_budget", "Over the session's fee budget", FEE_BUDGET_NEXT, {
        feesLeft: strkAmount(fees.left),
        needed: strkAmount(prepared.fee.max),
        resetsAt: fees.resetsAt === undefined ? null : Number(fees.resetsAt),
      });
    }
    return { stored, prepared, takes };
  };
  // A private action is already bound to a specific session and proof.
  const { stored, prepared, takes } = options.stored ? await preflight(options.stored) : await selectSession(ctx, preflight);
  const strk = await balanceOf(ctx.rpc, STRK, stored.account);
  const sendingStrk = calls.some((c) => c.to === 0n) ? 0n : outgoing.find((o) => o.token.address === STRK.address)?.amount ?? 0n;
  if (strk < prepared.fee.max + sendingStrk) {
    throw new CliError("out_of_gas", "Not enough STRK for the fee", "Ask the user to top the account up", {
      account: toHex(stored.account), balance: strkAmount(strk), needed: strkAmount(prepared.fee.max + sendingStrk),
    });
  }

  // The transaction's hash is the one that was signed. The node's answer isn't taken for it: a node
  // that names another transaction can't have that one's result read as this one's (Neon's review of
  // 2026-12-08, F2).
  const transactionHash = prepared.hash;
  // Kept before it goes out, so that a run cut short while it is sent still knows of it. From here on
  // it may be sent, whatever is answered, and a run after a lost answer doesn't send a second one.
  if (guarded) await saveUnconfirmed(ctx.network.name, { hash: transactionHash, account: prepared.sender, nonce: prepared.nonce, at: Date.now() });
  try {
    await submitSessionInvoke(ctx.rpc, prepared, key);
  } catch (error) {
    // Only the node's own refusal means it wasn't sent. Anything else may have gone out: an answer
    // that was lost, and also an HTTP 502 or 429 or an answer that can't be read, which arrive as an
    // RpcError too. Until 2026-12-08 every RpcError read as a refusal, and the next run paid again.
    if (guarded && !refusedByNode(error)) throw unconfirmed(transactionHash, "The transaction may have been sent, and the answer was lost");
    // Refused, so it wasn't sent. Where it was to take an earlier transaction's place, that one is
    // kept again: a refusal at its nonce most likely means it took the nonce itself, and the next run
    // then says so. Cleared instead, the next run paid again unwarned (Mythos's review of 2026-12-08, R3-2).
    if (guarded) await saveUnconfirmed(ctx.network.name, takes !== undefined ? earlier : undefined);
    const reason = reasonOf(error);
    if (reason) throw explain(reason);
    throw error;
  }
  let receipt;
  try {
    receipt = await ctx.rpc.waitForTransaction(transactionHash);
  } catch (error) {
    // It reverted, which is a result: nothing of it is still on its way.
    if (error instanceof TransactionRevertedError) {
      if (guarded) await saveUnconfirmed(ctx.network.name, undefined);
      throw explain(reasonOf(error) ?? "reverted");
    }
    // Any other failure of the wait says nothing of the transaction, which was sent.
    if (guarded) throw unconfirmed(transactionHash, "The transaction was sent, and its result isn't known yet");
    const reason = reasonOf(error);
    if (reason) throw explain(reason);
    throw error;
  }
  if (guarded) await saveUnconfirmed(ctx.network.name, undefined);
  // It went through. What is left for fees is read for the bot's sake, and a read that fails now must
  // not turn a payment that was made into an error: `outis budget` says what is left.
  const feesAfter = await Promise.resolve()
    .then(async () => (await feesLeft(ctx, stored, await ctx.now())).left)
    .catch(() => undefined);
  const fee = BigInt(receipt.actual_fee?.amount ?? 0);
  const access = isOpenAccess(stored.session.allowedMethods) ? "open" : "restricted";
  // amounts in whole STRK; what the fee budget was charged is the most the transaction could cost
  out.result(
    {
      transaction: toHex(transactionHash),
      account: toHex(stored.account),
      session: toHex(stored.hash),
      access,
      fee: strkAmount(fee),
      feeCharged: strkAmount(prepared.fee.max),
      feesLeft: feesAfter === undefined ? null : strkAmount(feesAfter),
    },
    [`${summary}: ${toHex(transactionHash)}`, `${access} session ${toHex(stored.hash)}`, `fee ${formatAmount(fee, 18)} STRK${feesAfter === undefined ? "" : `, ${formatAmount(feesAfter, 18)} STRK left for fees`}`],
  );
  return { feeMax: prepared.fee.max };
}

export async function send(ctx: Context, out: Printer, [amountText, tokenArg, to]: string[]): Promise<void> {
  if (!amountText || !tokenArg || !to) throw new CliError("usage", "outis send <amount> <token> <recipient>");
  const token = await resolveToken(ctx, tokenArg);
  const amount = parseAmount(amountText, token.decimals);
  if (amount === undefined || amount === 0n) throw new CliError("usage", `"${amountText}" isn't an amount of ${token.symbol}`);
  if (!isAddress(to)) throw new CliError("usage", `"${to}" isn't an address`);
  const call = transferCall(token, BigInt(to), amount);
  await act(ctx, out, [call], [{ token, amount }], `sent ${amountText} ${token.symbol} to ${to}`);
}

/** The most calls one transaction may make with `outis execute --calls`. */
export const MAX_CALLS = 16;
const ENTRYPOINT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ADDRESS = /^0x[0-9a-fA-F]{1,64}$/;
/**
 * Whether `text` is a contract's address: hex, not zero, and within the 251 bits an address has. The
 * hex alone let through numbers no address can be, up to 2^256, which the differential test against
 * starknet.js found at 20,000 rounds (2026-12-08). Such a call was refused later, with no usage error.
 */
const isAddress = (text: string): boolean => ADDRESS.test(text) && BigInt(text) !== 0n && BigInt(text) < 1n << 251n;

/**
 * The calls `outis execute --calls` sends, from what its file holds: a JSON array of
 * `{ "contract": "0x…", "entrypoint": "name", "calldata": ["…", "u256:N"] }`, one to sixteen of them,
 * calldata as for a single `execute`. They go out in one transaction, in this order, so they land
 * together or not at all: a swap's transfer to a router, the swap and taking what it bought, say.
 */
export function callsFrom(json: unknown): Call[] {
  if (!Array.isArray(json) || json.length === 0 || json.length > MAX_CALLS) throw new CliError("usage", `--calls takes a JSON array of 1 to ${MAX_CALLS} calls`);
  return json.map((entry: unknown, at) => callFrom(entry, `call ${at + 1}`));
}

/**
 * One call, checked: its contract is an address, its entry point a method's name, and each calldata
 * value a number that fits. `where` names it in the refusal. A single `execute` reads its arguments
 * through this too, so a call is read one way whichever form it comes in.
 */
function callFrom(entry: unknown, where: string): Call {
  const { contract, entrypoint, calldata = [] } = (entry ?? {}) as { contract?: unknown; entrypoint?: unknown; calldata?: unknown };
  if (typeof contract !== "string" || !isAddress(contract)) throw new CliError("usage", `${where}: "contract" isn't an address`);
  if (typeof entrypoint !== "string" || !ENTRYPOINT.test(entrypoint)) throw new CliError("usage", `${where}: "entrypoint" isn't a method's name`);
  if (!Array.isArray(calldata) || !calldata.every((value) => typeof value === "string")) throw new CliError("usage", `${where}: "calldata" isn't a list of strings`);
  let felts: bigint[];
  try {
    felts = parseCalldata(calldata);
  } catch {
    throw new CliError("usage", `${where}: its calldata has a value that isn't a number`);
  }
  return { to: BigInt(contract), selector: selector(entrypoint), calldata: felts };
}

/** What a file (or stdin, "-") holds, read as JSON. */
export async function readJson(source: string): Promise<unknown> {
  let text: string;
  try {
    if (source === "-") {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      text = Buffer.concat(chunks).toString("utf8");
    } else text = await readFile(source, "utf8");
  } catch {
    throw new CliError("usage", `Can't read ${source}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError("usage", `${source} isn't JSON`);
  }
}

/**
 * Sends one call (`outis execute <contract> <entrypoint> [calldata...]`), or several in one transaction
 * (`outis execute --calls <file|->`). Each call must be one the session allows, or nothing is sent.
 */
export async function execute(ctx: Context, out: Printer, [contract, entrypoint, ...calldata]: string[], callsFile?: string, approvals: string[] = []): Promise<void> {
  if (approvals.length) {
    if (approvals.length !== 1 || contract !== undefined || callsFile !== undefined) {
      throw new CliError("usage", "Run one --approval by itself");
    }
    const { policy, call, token, amount } = await parseApproval(ctx, approvals[0]!);
    await act(ctx, out, [call], [{ token, amount }], `${policy.entrypoint} on ${policy.spender} with ${token.symbol}`);
    return;
  }
  if (callsFile !== undefined && contract !== undefined) throw new CliError("usage", "Give the call as arguments, or the calls in --calls, not both");
  if (callsFile === undefined && (!contract || !entrypoint)) throw new CliError("usage", "outis execute <contract> <entrypoint> [calldata...], or outis execute --calls <calls.json | ->");
  const calls = callsFile === undefined ? [callFrom({ contract, entrypoint, calldata }, "the call")] : callsFrom(await readJson(callsFile));
  const names = callsFile === undefined ? `${entrypoint} on ${contract}` : `${calls.length} ${calls.length === 1 ? "call" : "calls"} in one transaction`;
  // What the calls send out isn't known here: the contract's spending limits still apply
  await act(ctx, out, calls, [], names);
}

export async function call(ctx: Context, out: Printer, [contract, entrypoint, ...calldata]: string[]): Promise<void> {
  if (!contract || !entrypoint) throw new CliError("usage", "outis call <contract> <entrypoint> [calldata...]");
  const result = await ctx.rpc.call(BigInt(contract), selector(entrypoint), parseCalldata(calldata));
  out.result({ result: result.map(toHex) }, result.map(toHex));
}

export async function transaction(ctx: Context, out: Printer, [hash]: string[], wait: boolean): Promise<void> {
  if (!hash) throw new CliError("usage", "outis tx <hash> [--wait]");
  const receipt = wait ? await ctx.rpc.waitForTransaction(BigInt(hash)).catch((e) => (e instanceof TransactionRevertedError ? e.receipt : Promise.reject(e))) : await ctx.rpc.receipt(BigInt(hash));
  if (!receipt) {
    out.result({ transaction: hash, status: "unknown" }, [`${hash}: not found (yet)`]);
    return;
  }
  out.result(
    { transaction: hash, status: receipt.execution_status, finality: receipt.finality_status, revertReason: receipt.revert_reason ?? null },
    [`${hash}: ${receipt.execution_status} (${receipt.finality_status})${receipt.revert_reason ? `: ${receipt.revert_reason}` : ""}`],
  );
}

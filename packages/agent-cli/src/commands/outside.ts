import { selector, toHex, type Call } from "@outis-wallet/agent/core";
import {
  ANY_CALLER,
  isOpenAccess,
  MethodNotAllowedError,
  executeFromOutsideCall,
  outsideExecutionHash,
  randomNonce,
  sessionHash,
  sessionMessageHash,
  sessionProofs,
  sessionSignature,
  type SessionKey,
} from "@outis-wallet/agent";
import { unsupportedOpenMethod, checkQuota, callsFrom, readJson } from "./act.ts";
import { parseApproval } from "./approval.ts";
import { type Context, checkRegistration, selectSession } from "../context.ts";
import { CliError, type Printer } from "../output.ts";
import { loadKey, type StoredSession } from "../store.ts";

const MAX_FELT = 1n << 251n;
const MAX_ADDRESS = 1n << 251n;
const DEFAULT_VALID_FOR = 300;
const MAX_VALID_FOR = 86400;

function felt(text: string, name: string, max: bigint): bigint {
  if (!/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(text)) throw new CliError("usage", `${name} must be a nonzero integer`);
  const value = BigInt(text);
  if (value <= 0n || value >= max) throw new CliError("usage", `${name} is out of range`);
  return value;
}

/** A specific fee-paying account, so someone else cannot choose when the signed move lands. */
export function outsideCaller(text: string | undefined): bigint {
  if (text === undefined || !/^0x[0-9a-fA-F]+$/.test(text)) {
    throw new CliError("usage", "--caller needs the relayer account's address (0x…)");
  }
  const caller = felt(text, "--caller", MAX_ADDRESS);
  if (caller === ANY_CALLER) throw new CliError("usage", "--caller must name a specific relayer, not ANY_CALLER");
  return caller;
}

export function outsideValidFor(text: string | undefined): bigint {
  const seconds = text === undefined ? DEFAULT_VALID_FOR : Number(text);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_VALID_FOR) {
    throw new CliError("usage", `--valid-for must be 1 to ${MAX_VALID_FOR} seconds`);
  }
  return BigInt(seconds);
}

export function outsideNonce(text: string | undefined): bigint {
  return text === undefined ? randomNonce() : felt(text, "--nonce", MAX_FELT);
}

/** Pure construction of the SNIP-9 v2 call; the caller submits and pays for it later. */
export function signedOutsideCall(args: {
  stored: StoredSession;
  key: SessionKey;
  chainId: bigint;
  calls: Call[];
  caller: bigint;
  nonce: bigint;
  now: bigint;
  validFor: bigint;
}) {
  const { stored, key, chainId, calls, caller, nonce, now, validFor } = args;
  const identity = sessionHash(stored.session, chainId, stored.account);
  if (identity !== stored.hash) throw new CliError("no_session", "The stored session does not match its hash", "Run `outis sync`");
  if (stored.session.expiresAt < now + validFor) {
    throw new CliError("session_expired", "The session ends before this outside execution would expire", "Use a shorter --valid-for, or request a new session");
  }
  const execution = {
    caller,
    nonce,
    executeAfter: now > 0n ? now - 1n : 0n,
    executeBefore: now + validFor,
    calls,
  };
  const executionHash = outsideExecutionHash(execution, chainId, stored.account);
  const signature = sessionSignature({
    session: stored.session,
    sessionSignature: key.sign(sessionMessageHash(executionHash, identity)),
    proofs: sessionProofs(stored.session, calls, stored.account),
  });
  const relay = executeFromOutsideCall(stored.account, execution, signature);
  return {
    account: toHex(stored.account),
    session: toHex(identity),
    access: isOpenAccess(stored.session.allowedMethods) ? "open" : "restricted",
    caller: toHex(caller),
    nonce: toHex(nonce),
    executeAfter: Number(execution.executeAfter),
    executeBefore: Number(execution.executeBefore),
    executionHash: toHex(executionHash),
    relayCall: {
      contract: toHex(relay.to),
      entrypoint: "execute_from_outside_v2",
      calldata: relay.calldata.map(toHex),
    },
  };
}

/** Signs permitted calls for a separate fee-paying account; this command never broadcasts. */
export async function outside(ctx: Context, out: Printer, callsFile: string | undefined, callerText: string | undefined, nonceText: string | undefined, validForText: string | undefined, approvalText?: string): Promise<void> {
  if ((callsFile === undefined) === (approvalText === undefined)) {
    throw new CliError("usage", "outis outside takes exactly one of --calls or --approval");
  }
  const caller = outsideCaller(callerText);
  const nonce = outsideNonce(nonceText);
  const validFor = outsideValidFor(validForText);
  const calls = approvalText === undefined
    ? callsFrom(await readJson(callsFile!))
    : [(await parseApproval(ctx, approvalText)).call];
  const now = await ctx.now();
  const stored = await selectSession(ctx, async (candidate) => {
    try {
      sessionProofs(candidate.session, calls, candidate.account);
    } catch (error) {
      if (error instanceof MethodNotAllowedError) {
        if (isOpenAccess(candidate.session.allowedMethods)) throw unsupportedOpenMethod();
        if (approvalText !== undefined) throw new CliError("method_not_allowed", "This bounded operation is outside the approved session", "Request the exact operation using outis connect --approval");
        throw new CliError("method_not_allowed", "The session does not allow these calls", "Request their methods with `outis connect --method`");
      }
      throw error;
    }
    if (candidate.session.expiresAt < now + validFor) {
      throw new CliError("session_expired", "The session ends before this outside execution would expire", "Use a shorter --valid-for, or request a new session");
    }
    await checkRegistration(ctx, candidate);
    await checkQuota(ctx, candidate, calls, now);
    return candidate;
  });
  const [available] = await ctx.rpc.call(stored.account, selector("is_valid_outside_execution_nonce"), [nonce]);
  if (available !== 1n) throw new CliError("usage", "This outside nonce has already been used", "Choose a new --nonce, or check whether the action already landed");
  const key = await loadKey(ctx.network.name);
  if (!key) throw new CliError("not_connected", "The session key is missing", "Run `outis status`");
  const result = signedOutsideCall({ stored, key, chainId: await ctx.chainId(), calls, caller, nonce, now, validFor });
  out.result(result, [
    `${result.access} session ${result.session}`,
    `outside nonce ${result.nonce}, valid until ${result.executeBefore}`,
    `relayer call ${JSON.stringify(result.relayCall)}`,
  ]);
}

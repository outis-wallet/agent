import { hash, shortString } from "starknet";
import { SN_MAIN, selector, toHex, u256ToFelts, type Call, type Token } from "./core/index.ts";

const DOMAIN = BigInt(shortString.encodeShortString("outis/approval/v1"));
const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
const MAX_AMOUNT = (1n << 128n) - 1n;
export const UNSUPPORTED_SESSION_METHODS = new Set([
  "permit", "approveAndCall", "approve_and_call", "authorizeOperator", "authorize_operator", "decreaseAllowance", "decrease_allowance",
  "transferAndCall", "transfer_and_call", "safeTransfer", "safe_transfer", "batchTransfer", "batch_transfer",
  "approve", "increase_allowance", "increaseAllowance", "set_approval_for_all", "setApprovalForAll",
  "transfer_from", "transferFrom", "safe_transfer_from", "safeTransferFrom",
  "safe_batch_transfer_from", "safeBatchTransferFrom",
]);

/** Additional known token aliases for display and CLI input; this is not an approval allowlist. */
export function approvalTokens(chainId: bigint): Token[] {
  return chainId === SN_MAIN ? [{
    address: 0x0452810188c4cb3aebd63711a3b445755bc0d6c4f27b923fdd99b1a118858136n,
    symbol: "DTICKET", decimals: 18,
  }] : [];
}

export type RequestedApproval = {
  token: string;
  spender: string;
  entrypoint: string;
  /** Base units, exact per invocation. The token's spending limit is the shared lifetime cap. */
  amount: string;
  calldata: string[];
};

function address(s: string): bigint {
  if (typeof s !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(s) || BigInt(s) === 0n || BigInt(s) >= 1n << 251n) {
    throw new Error("invalid approval address");
  }
  return BigInt(s);
}

/** Rebuild the reviewed operation, including all arguments. Zero is reserved by the session interpreter. */
export function boundedApprovalCall(policy: RequestedApproval): Call {
  const token = address(policy.token);
  const spender = address(policy.spender);
  if (token === spender || typeof policy.entrypoint !== "string" ||
      !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(policy.entrypoint) || policy.entrypoint === "transfer" || UNSUPPORTED_SESSION_METHODS.has(policy.entrypoint)) {
    throw new Error("invalid approval action");
  }
  if (typeof policy.amount !== "string" || !/^[1-9][0-9]{0,38}$/.test(policy.amount) || BigInt(policy.amount) > MAX_AMOUNT) {
    throw new Error("invalid approval amount");
  }
  if (!Array.isArray(policy.calldata) || policy.calldata.length > 128) throw new Error("invalid approval arguments");
  const args = policy.calldata.map((v) => {
    if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v) || BigInt(v) >= FIELD) throw new Error("invalid approval felt");
    return BigInt(v);
  });
  const calldata = [DOMAIN, token, ...u256ToFelts(BigInt(policy.amount)), spender, selector(policy.entrypoint), BigInt(args.length), ...args];
  return { to: 0n, selector: BigInt(hash.computePoseidonHashOnElements(calldata)), calldata };
}

/** Validate an already encoded operation before signing, including the inner action.
 * The account independently checks the same payload and the remaining on-chain quota.
 */
export function validBoundedApproval(call: Call, account?: bigint): boolean {
  const data = call.calldata;
  if (call.to !== 0n || data.length < 7 || data.some(v => v < 0n || v >= FIELD)) return false;
  const [tag, token, low, high, spender, method, count] = data as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, ...bigint[]];
  return tag === DOMAIN && count === BigInt(data.length - 7) &&
    token > 0n && token < 1n << 251n && token !== account &&
    spender > 0n && spender < 1n << 251n && spender !== account && spender !== token &&
    low <= MAX_AMOUNT && high <= MAX_AMOUNT && (low !== 0n || high !== 0n) &&
    (low !== MAX_AMOUNT || high !== MAX_AMOUNT) &&
    method !== selector("transfer") && ![...UNSUPPORTED_SESSION_METHODS].some(name => selector(name) === method) &&
    call.selector === BigInt(hash.computePoseidonHashOnElements(data));
}

/** Recompute the commitment instead of accepting a supplied digest. */
export function checkedApprovals(
  input: unknown, limits: {token: string; amount: string}[], methods: {contract: string; selector: string}[],
): RequestedApproval[] {
  if (!Array.isArray(input) || !input.length || input.length > 8) throw new Error("invalid approval list");
  const seen = new Set<bigint>();
  return input.map((item: RequestedApproval) => {
    const call = boundedApprovalCall(item);
    const token = BigInt(item.token);
    const spender = BigInt(item.spender);
    const budget = limits.find((l) => BigInt(l.token) === token);
    if (!budget || BigInt(budget.amount) < BigInt(item.amount)) throw new Error("approval needs a sufficient token budget");
    if (methods.some((m) => BigInt(m.contract) === spender && BigInt(m.selector) === selector(item.entrypoint))) {
      throw new Error("request the exact action without a separate unrestricted method");
    }
    if (seen.has(call.selector)) throw new Error("duplicate approval");
    seen.add(call.selector);
    return { token: toHex(token), spender: toHex(spender), entrypoint: item.entrypoint, amount: item.amount, calldata: item.calldata.map((v) => toHex(BigInt(v))) };
  });
}

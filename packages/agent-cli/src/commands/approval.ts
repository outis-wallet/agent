import { approvalTokens, boundedApprovalCall, limitTokens, type RequestedApproval } from "@outis-wallet/agent";
import { parseAmount, toHex, tokenInfo } from "@outis-wallet/agent/core";
import { parseCalldata } from "../calldata.ts";
import type { Context } from "../context.ts";
import { CliError } from "../output.ts";

/** Use the same syntax and token units at request and execution time. */
export async function parseApproval(ctx: Context, text: string) {
  const chainId = await ctx.chainId();
  const [symbol = "", spender = "", entrypoint = "", quantity = "", ...args] = text.split(":");
  const known = [...limitTokens(chainId), ...approvalTokens(chainId)];
  const token = /^0x[0-9a-fA-F]{1,64}$/.test(symbol)
    ? await tokenInfo(ctx.rpc, BigInt(symbol))
    : known.find((t) => t.symbol.toLowerCase() === symbol.toLowerCase());
  if (!token) throw new CliError("usage", "Unknown approval token; give its contract address");
  try {
    const amount = parseAmount(quantity, token.decimals);
    if (!amount || !/^0x[0-9a-fA-F]{1,64}$/.test(spender)) throw new Error("invalid amount or spender");
    const policy: RequestedApproval = {
      token: toHex(token.address), spender: toHex(BigInt(spender)), entrypoint, amount: amount.toString(),
      calldata: parseCalldata(args.length ? args.join(":").split(",") : []).map(toHex),
    };
    return { policy, call: boundedApprovalCall(policy), token, amount };
  } catch (e) {
    throw new CliError("usage", `--approval takes TOKEN:SPENDER:ENTRYPOINT:AMOUNT[:ARG,...] (${e instanceof Error ? e.message : "invalid approval"})`);
  }
}

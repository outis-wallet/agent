import { approvalTokens, boundedApprovalCall, limitTokens, type RequestedApproval } from "@outis-wallet/agent";
import { parseAmount, toHex } from "@outis-wallet/agent/core";
import { parseCalldata } from "../calldata.ts";
import { CliError } from "../output.ts";

/** Use the same syntax and pinned token units at request and execution time. */
export function parseApproval(chainId: bigint, text: string) {
  const [symbol = "", spender = "", entrypoint = "", quantity = "", ...args] = text.split(":");
  const token = [...limitTokens(chainId), ...approvalTokens(chainId)].find((t) =>
    t.symbol.toLowerCase() === symbol.toLowerCase() || (/^0x[0-9a-fA-F]{1,64}$/.test(symbol) && t.address === BigInt(symbol)),
  );
  if (!token) throw new CliError("usage", "The approval token is not supported on this network");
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

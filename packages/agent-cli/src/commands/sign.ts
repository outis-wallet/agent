import { readFile } from "node:fs/promises";
import { toHex } from "@outis-wallet/agent/core";
import { structHash, structValues } from "@outis-wallet/typed-data";
import { messageProof, revisionOneMessage, MessageNotAllowedError, sessionMessageSignature } from "@outis-wallet/agent";
import type { TypedData } from "starknet";
import { type Context, selectSession, checkRegistration } from "../context.ts";
import { CliError, type Printer } from "../output.ts";
import { loadKey } from "../store.ts";

// Signing SNIP-12 (revision 1) messages in the session, for anything that checks the account's
// `is_valid_signature`. A signature is only good while its session is: an app that checks it later
// (Surround checks a game's terms when it settles, up to a day later) must not be handed one that
// outlives the session, so the CLI refuses to sign when less than `minLife` seconds are left.

export async function sign(ctx: Context, out: Printer, [file]: string[], minLifeSeconds: number): Promise<void> {
  if (!file) throw new CliError("usage", "outis sign <typed-data.json | ->");
  const text = file === "-" ? await readStdin() : await readFile(file, "utf8");
  let message: TypedData;
  try {
    message = JSON.parse(text) as TypedData;
  } catch {
    throw new CliError("usage", "The typed data isn't valid JSON");
  }
  let kind: { domainHash: bigint; typeHash: bigint };
  try {
    message = revisionOneMessage(message);
    const [typeHash] = structValues(message.types, message.primaryType, message.message, "1");
    if (typeHash === undefined) throw new Error("Missing message type");
    kind = { domainHash: structHash(message.types, "StarknetDomain", message.domain, "1"), typeHash };
  } catch (error) {
    throw new CliError("usage", error instanceof Error ? error.message : "Invalid typed data");
  }
  const now = await ctx.now();
  const stored = await selectSession(ctx, async (candidate) => {
    try {
      messageProof(candidate.session, kind);
    } catch (error) {
      if (error instanceof MessageNotAllowedError) throw new CliError("method_not_allowed", "The session doesn't allow signing this kind of message", "Request it with `outis connect --message`");
      throw error;
    }
    if (candidate.session.expiresAt - now < BigInt(minLifeSeconds)) {
      throw new CliError("session_expired", `The session ends in less than ${minLifeSeconds} seconds`, "Run `outis connect` for a new session, or pass --min-life 0 for a message checked right away");
    }
    await checkRegistration(ctx, candidate);
    return candidate;
  });
  const key = (await loadKey(ctx.network.name))!;
  const signature = sessionMessageSignature({ session: stored.session, chainId: await ctx.chainId(), account: stored.account, message, key });
  out.result(
    { account: toHex(stored.account), session: toHex(stored.hash), signature: signature.map(toHex), validUntil: Number(stored.session.expiresAt) },
    [`account   ${toHex(stored.account)}`, `signature ${JSON.stringify(signature.map(toHex))}`],
  );
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

import { selector, toHex, type Call, type ResourceBounds } from "./core/index.ts";
import { invokeTransactionHash } from "./core/transactions.ts";
import { sessionPoolSignature, type Session, type SessionKey } from "./session.ts";
import { ec } from "starknet";

// What an agent needs to act in a STRK20 privacy pool with its session: the account's viewing key,
// handed over by the wallet, and a signature for each private action. A private action is a
// transaction "sent by the pool" that a prover runs; in that run the pool asks the account about the
// transaction's hash (`is_valid_signature`), and the account answers a session that names that pool
// (`['session', 'pool', ...]`, session.ts).

/**
 * A viewing key is a scalar of the Stark curve below half its order: the pool takes no other
 * (`PRIVATE_KEY_NOT_CANONICAL`), so that a key and its negative, which share a public x coordinate,
 * are never both keys.
 */
const HALF_ORDER = ec.starkCurve.CURVE.n / 2n;
const isViewingKey = (value: bigint) => value > 0n && value < HALF_ORDER;
const CODE_PREFIX = "outis-vk1.";
const SALT = new TextEncoder().encode("outis/agent/viewing-key/v1");

/** What a sealed viewing key is for: one account in one pool on one chain, for one session key. */
export type ViewingKeyContext = { chainId: bigint; account: bigint; pool: bigint };

const bytes32 = (value: bigint): Uint8Array => {
  if (value < 0n || value >= 1n << 256n) throw new RangeError("Not a 256-bit value");
  return Uint8Array.from({ length: 32 }, (_, i) => Number((value >> BigInt(8 * (31 - i))) & 0xffn));
};
const fromBytes = (value: Uint8Array): bigint => value.reduce((total, byte) => (total << 8n) | BigInt(byte), 0n);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const toBase64Url = (value: Uint8Array): string => btoa(String.fromCharCode(...value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
function fromBase64Url(text: string): Uint8Array {
  // A length of 1 mod 4 is no base64 at all
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw new Error("Not a viewing key code");
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

/** The longest prover address a code carries, in bytes. */
const MAX_PROVER_URL = 256;

/**
 * Whether `url` is an address a viewing key may be sent to: over https, so that only the prover reads
 * it, or over http on this machine.
 */
export function isProverUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (new TextEncoder().encode(url).length > MAX_PROVER_URL || parsed.username || parsed.password) return false;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  return parsed.protocol === "https:" || (parsed.protocol === "http:" && local);
}

/** The point with this x coordinate and an even y, compressed. Either y gives the same shared x. */
function pointOf(pubkey: bigint): string {
  return ec.starkCurve.ProjectivePoint.fromHex(`02${pubkey.toString(16).padStart(64, "0")}`).toHex(true);
}

/** The AES-256-GCM key and nonce for one sealing: from the shared secret, bound to everything the code is for. */
async function cipher(shared: Uint8Array, ephemeral: Uint8Array, sessionPubkey: bigint, context: ViewingKeyContext): Promise<{ key: CryptoKey; iv: Uint8Array; bound: Uint8Array }> {
  const bound = concat(bytes32(context.chainId), bytes32(context.account), bytes32(context.pool), bytes32(sessionPubkey), ephemeral);
  const material = await crypto.subtle.importKey("raw", shared as BufferSource, "HKDF", false, ["deriveBits"]);
  const derived = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: SALT as BufferSource, info: bound as BufferSource }, material, 44 * 8));
  const key = await crypto.subtle.importKey("raw", derived.slice(0, 32) as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { key, iv: derived.slice(32), bound };
}

/**
 * Seals an account's viewing key to a session key, with the address of the prover the key may be sent
 * to, as a code the user pastes to their bot. The wallet makes it, for the account, pool and chain it
 * registered the session on. Only the holder of the session key can open it, so the chat it passes
 * through doesn't learn the viewing key.
 *
 * The code says nothing about who made it: anyone can seal any key to a public session key. What makes
 * a key the right one is the pool, which keeps the public part of the key the account registered. The
 * CLI checks an opened key against it before using it. That check is also what makes the prover's
 * address the wallet's own: only someone who knows the registered key can make a code that passes it.
 * So the bot takes its prover from the code and from nowhere else. A prover named on a command line
 * could be anyone's, and a viewing key sent to it can never be taken back or changed.
 */
export async function sealViewingKey(args: { viewingKey: bigint; prover: string; sessionPubkey: bigint; context: ViewingKeyContext }): Promise<string> {
  const { viewingKey, prover, sessionPubkey, context } = args;
  if (!isViewingKey(viewingKey)) throw new RangeError("Not a viewing key");
  if (!isProverUrl(prover)) throw new RangeError("Not a prover's address: https, or http on this machine");
  // A fresh key for each sealing, so the cipher's key and nonce are never used twice.
  const secret = ec.starkCurve.utils.randomPrivateKey();
  const ephemeral = ec.starkCurve.getPublicKey(secret, true);
  const shared = ec.starkCurve.getSharedSecret(secret, pointOf(sessionPubkey)).slice(1);
  const { key, iv, bound } = await cipher(shared, ephemeral, sessionPubkey, context);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: bound as BufferSource }, key, concat(bytes32(viewingKey), new TextEncoder().encode(prover)) as BufferSource));
  return CODE_PREFIX + toBase64Url(concat(ephemeral, sealed));
}

/**
 * Opens a sealed viewing key with the session key it was sealed to: the key, and the prover's address
 * sealed with it. Throws for a code that isn't one, or that was made for another session key, account,
 * pool or chain.
 */
export async function openViewingKey(code: string, args: { key: SessionKey; context: ViewingKeyContext }): Promise<{ viewingKey: bigint; prover: string }> {
  const { key, context } = args;
  const wrong = new Error("This code doesn't open with this session: it is for another agent, account or pool, or isn't whole");
  if (!code.startsWith(CODE_PREFIX)) throw new Error("Not a viewing key code");
  let raw: Uint8Array;
  try {
    raw = fromBase64Url(code.slice(CODE_PREFIX.length));
  } catch {
    throw new Error("Not a viewing key code");
  }
  // A compressed point, the 32 bytes of the key, the prover's address, and the cipher's 16-byte tag
  if (raw.length <= 33 + 32 + 16 || raw.length > 33 + 32 + MAX_PROVER_URL + 16) throw wrong;
  const ephemeral = raw.slice(0, 33);
  let shared: Uint8Array;
  try {
    shared = key.sharedSecret(ephemeral);
  } catch {
    throw wrong;
  }
  const { key: aes, iv, bound } = await cipher(shared, ephemeral, key.signer.pubkey, context);
  let opened: Uint8Array;
  try {
    opened = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: bound as BufferSource }, aes, raw.slice(33) as BufferSource));
  } catch {
    throw wrong;
  }
  const viewingKey = fromBytes(opened.slice(0, 32));
  let prover: string;
  try {
    prover = new TextDecoder("utf-8", { fatal: true }).decode(opened.slice(32));
  } catch {
    throw wrong;
  }
  if (!isViewingKey(viewingKey) || !isProverUrl(prover)) throw wrong;
  return { viewingKey, prover };
}

/** The public part of a viewing key, as the pool keeps it for the account that registered it (`get_public_key`). */
export function viewingPublicKey(viewingKey: bigint): bigint {
  return BigInt(ec.starkCurve.getStarkKey(toHex(viewingKey)));
}

/** A call as the pool's SDK hands it to a signer. */
export type PoolCall = { contractAddress: string; entrypoint: string; calldata: string[] };

/** The transaction the prover will run, as the pool's SDK describes it to a signer. */
export type PoolTransactionDetails = {
  walletAddress: string;
  chainId: string;
  nonce: bigint | number | string;
  version: string;
  tip: bigint | number | string;
  resourceBounds: Record<string, { max_amount: bigint | number | string; max_price_per_unit: bigint | number | string }>;
  paymasterData: unknown[];
  accountDeploymentData: unknown[];
  /** Where the nonce and the fee data are kept, if the SDK says: only L1, which is what the hash is made for. */
  nonceDataAvailabilityMode?: unknown;
  feeDataAvailabilityMode?: unknown;
};

const COMPILE_ACTIONS = selector("compile_actions");
/** The field's prime: a felt is below it. */
const PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
/** A value the transaction hash takes as it is given, not as its remainder: within its type. */
function within(value: bigint | number | string, limit: bigint, what: string): bigint {
  const number = typeof value === "string" && value === "" ? -1n : BigInt(value);
  if (number < 0n || number >= limit) throw new Error(`${what} is out of range`);
  return number;
}

/**
 * The hash of the transaction the pool runs for a private action: a version 3 invoke whose sender is
 * the pool, calling the pool's `compile_actions` for the account. This is the hash the pool asks the
 * account about. Anything the hash would not cover as given is refused, not ignored: a tip, paymaster
 * or deployment data, another version, a data availability mode other than L1, a resource this
 * package doesn't know.
 */
export function poolActionHash(args: { pool: bigint; chainId: bigint; account: bigint; calls: PoolCall[]; details: PoolTransactionDetails }): bigint {
  const { pool, chainId, account, calls, details } = args;
  const [call] = calls;
  if (calls.length !== 1 || !call) throw new Error("A private action is one call on the pool");
  if (BigInt(call.contractAddress) !== pool || BigInt(details.walletAddress) !== pool) throw new Error("Not a transaction of the session's pool");
  if (selector(call.entrypoint) !== COMPILE_ACTIONS) throw new Error("Not a private action");
  // compile_actions(user_addr, user_private_key, client_actions): the account the actions are of comes first
  if (call.calldata.length === 0 || BigInt(call.calldata[0]!) !== account) throw new Error("Not a private action of this account");
  if (BigInt(details.chainId) !== chainId) throw new Error("Not a transaction on the session's chain");
  if (BigInt(details.version) !== 3n) throw new Error("Not a version 3 transaction");
  if (BigInt(details.tip) !== 0n || details.paymasterData.length !== 0 || details.accountDeploymentData.length !== 0) {
    throw new Error("A private action carries no tip, paymaster data or deployment data");
  }
  for (const mode of [details.nonceDataAvailabilityMode, details.feeDataAvailabilityMode]) {
    if (mode !== undefined && mode !== "L1" && mode !== 0 && mode !== 0n) throw new Error("A private action keeps its nonce and fee data on L1");
  }
  const resources = Object.keys(details.resourceBounds).sort().join(",");
  if (resources !== "l1_data_gas,l1_gas,l2_gas") throw new Error("Unknown resource bounds");
  const bound = (name: string) => {
    const { max_amount, max_price_per_unit } = details.resourceBounds[name]!;
    return { maxAmount: within(max_amount, 1n << 64n, "A resource's amount"), maxPricePerUnit: within(max_price_per_unit, 1n << 128n, "A resource's price") };
  };
  const bounds: ResourceBounds = { l1Gas: bound("l1_gas"), l2Gas: bound("l2_gas"), l1DataGas: bound("l1_data_gas") };
  const poolCall: Call = { to: pool, selector: COMPILE_ACTIONS, calldata: call.calldata.map((felt) => within(felt, PRIME, "A felt of the calldata")) };
  return invokeTransactionHash({ chainId, sender: pool, calls: [poolCall], nonce: within(details.nonce, PRIME, "The nonce"), bounds });
}

/**
 * Signs the account's private actions with a session, for the pool's SDK (its `account.signer`). Each
 * signature is for one transaction of the session's pool, for this account with its own viewing key,
 * and for nothing else the SDK might hand it.
 *
 * It never signs a registration of the account (`SetViewingKey`): whoever registers an account
 * chooses its viewing key for good, and that is the owner's to do. The pool takes a registration only
 * as the first of a transaction's actions (they come in phases, registration first), so the first is
 * the one to refuse. What the other actions are is for the caller to check: this package doesn't read them.
 */
export function sessionPoolSigner(args: { session: Session; chainId: bigint; account: bigint; key: SessionKey; viewingKey: bigint }): {
  signTransaction(calls: PoolCall[], details: PoolTransactionDetails): Promise<string[]>;
} {
  const { session, chainId, account, key, viewingKey } = args;
  if (session.pool === 0n) throw new Error("The session names no pool");
  return {
    async signTransaction(calls, details) {
      const actionHash = poolActionHash({ pool: session.pool, chainId, account, calls, details });
      // compile_actions(user_addr, user_private_key, client_actions: [count, variant, ...])
      const [, carried, count, first] = calls[0]!.calldata.map((felt) => BigInt(felt));
      if (carried !== viewingKey) throw new Error("Not a private action with this account's viewing key");
      if (count === undefined || (count > 0n && first === 0n)) throw new Error("A session never registers the account in a pool");
      return sessionPoolSignature({ session, chainId, account, actionHash, key }).map(toHex);
    },
  };
}

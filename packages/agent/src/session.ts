import {
  bytesToBigInt,
  selector,
  signerGuid,
  toHex,
  u256ToFelts,
  type Call,
  type Signer,
  type SignerSignature,
} from "./core/index.ts";
import { UNSUPPORTED_SESSION_METHODS, validBoundedApproval } from "./approval.ts";
import { encodeValue, structHash, structValues, typedDataHash } from "@outis-wallet/typed-data";
import { ec, hash, merkle, shortString, type TypedData } from "starknet";

// A session of an agent account, as the contract defines it (agent-account/src/session/). The owner
// registers the session; the session key then signs the account's transactions and messages. Both
// sides build the same SNIP-12 typed data: agent-account/scripts/session-fixture.mjs and the Cairo
// test `session_hash_matches_starknet_js` pin the encoding, and this package's tests check it again.
// Every SNIP-12 hash here is the outis-typed-data crate's (crates/typed-data, which the keychain
// hashes with too), so that what an agent signs and what the keychain reviews can't be hashed two ways.

/** First felt of every session signature. The account's own signature paths refuse anything that starts with it. */
export const SESSION_MAGIC = BigInt(shortString.encodeShortString("session"));
/** Legacy sessions can be inspected for history, never reissued or signed. */
function requireCurrentPolicy(session: Session): void {
  if (session.policyVersion !== 2) throw new Error("Legacy session. Request a fresh approval with the current CLI.");
}

function signaturePrefix(session: Session): bigint[] {
  requireCurrentPolicy(session);
  return [SESSION_MAGIC, BigInt(shortString.encodeShortString("v2"))];
}

/** Third felt of a session signature, following the magic and version. */
export const SESSION_KIND = {
  /** A transaction of the account, or an outside execution. */
  transaction: BigInt(shortString.encodeShortString("transaction")),
  /** A SNIP-12 message of a kind the session lists, for `is_valid_signature`. */
  message: BigInt(shortString.encodeShortString("message")),
  /** A private action of the account in the session's pool, for the `is_valid_signature` call that pool makes. */
  pool: BigInt(shortString.encodeShortString("pool")),
} as const;

/**
 * The type hash of the STRK20 pool's `CallSet` message (starkware-libs/starknet-privacy,
 * packages/privacy/src/snip12.cairo). The pool takes an account's signature of that message as
 * authority for the account's private actions, and the message's domain names no pool. A session that
 * listed it could act in every pool whatever its `pool` field says, so no session may list it.
 */
export const POOL_CALL_SET_TYPE_HASH = BigInt(
  hash.getSelectorFromName(
    '"CallSet"("Calls":"Call*","AdditionalData":"felt*")"Call"("To":"ContractAddress","Selector":"selector","Calldata":"felt*")',
  ),
);

const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;
/** A contract address is below 2^251. */
const MAX_ADDRESS = (1n << 251n) - 1n;

const DOMAIN_TYPE = [
  { name: "name", type: "shortstring" },
  { name: "version", type: "shortstring" },
  { name: "chainId", type: "shortstring" },
  { name: "revision", type: "shortstring" },
];

/**
 * The session's types. The allowed methods and messages are Merkle roots typed as felts, not SNIP-12
 * merkletrees: a session may allow none of either, and starknet.js can't hash an empty merkletree.
 */
export const SESSION_TYPES = {
  StarknetDomain: DOMAIN_TYPE,
  "Spending Limit": [
    { name: "Token", type: "ContractAddress" },
    { name: "Amount", type: "u256" },
    { name: "Period", type: "u128" },
  ],
  "Fee Limit": [
    { name: "Amount", type: "u128" },
    { name: "Period", type: "u128" },
  ],
  Session: [
    { name: "Expires At", type: "timestamp" },
    { name: "Allowed Methods", type: "felt" },
    { name: "Allowed Messages", type: "felt" },
    { name: "Spending Limits", type: "Spending Limit*" },
    { name: "Fee Limit", type: "Fee Limit" },
    { name: "Metadata", type: "string" },
    { name: "Session Key", type: "felt" },
    { name: "Pool", type: "ContractAddress" },
  ],
};

/** The structs the Merkle leaves of the allowed methods and messages are hashed as. */
const LEAF_TYPES = {
  StarknetDomain: DOMAIN_TYPE,
  "Allowed Method": [
    { name: "Contract Address", type: "ContractAddress" },
    { name: "selector", type: "selector" },
  ],
  "Allowed Message": [
    { name: "Domain Hash", type: "felt" },
    { name: "Type Hash", type: "felt" },
  ],
};

/** A method a session may call: one entry point of one contract. */
export type AllowedMethod = { contract: bigint; selector: bigint };

/** A kind of SNIP-12 revision 1 message a session may sign: its domain hash and its primary type's hash. */
export type AllowedMessage = { domainHash: bigint; typeHash: bigint };

/** How much of `token` a session may spend in each `period` seconds (0: for the life of the session). */
export type SpendingLimit = { token: bigint; amount: bigint; period: bigint };

/**
 * How much the session's transactions may pay in fees, in fri, each `period` seconds. Each is charged
 * the most it can cost. An amount of 0: the session sends no transactions of its own.
 */
export type FeeLimit = { amount: bigint; period: bigint };

export type Session = {
  /** Absent on legacy balance sessions. Version 2 counts nominal grants and direct transfers for life. */
  policyVersion?: 1 | 2;
  /** Unix seconds; the session works up to and including this time, its transactions until an hour before. */
  expiresAt: bigint;
  allowedMethods: AllowedMethod[];
  allowedMessages: AllowedMessage[];
  spendingLimits: SpendingLimit[];
  feeLimit: FeeLimit;
  /**
   * Free text the owner signs with the session. Revocation and spending are kept per session hash,
   * so a new session needs something unique here to get a fresh budget.
   */
  metadata: string;
  /** GUID of the session key's signer. */
  sessionKey: bigint;
  /**
   * The STRK20 privacy pool the session may authorize the account's private actions in, 0 for none.
   * Any action there, with no limit inside the pool. What can enter the pool from the account's public
   * balance is the allowance the owner gave the pool. The v2 quota does not meter withdrawals via that allowance.
   */
  pool: bigint;
};

function assertFits(value: bigint, max: bigint, what: string): void {
  if (value < 0n || value > max) throw new RangeError(`${what} is out of range`);
}

/** One reserved leaf. A missing list, an empty root or an ordinary approval never implies Open. */
export const OPEN_ACCESS = Object.freeze({ contract: 0n, selector: BigInt(shortString.encodeShortString("outis/open/v1")) });
const openMarker = (m: AllowedMethod) => m.contract === OPEN_ACCESS.contract && m.selector === OPEN_ACCESS.selector;

export function isOpenAccess(methods: readonly AllowedMethod[]): boolean {
  return methods.length === 1 && openMarker(methods[0]!);
}

function assertValid(session: Session): void {
  if (session.allowedMethods.some(openMarker) && (!isOpenAccess(session.allowedMethods) || session.policyVersion !== 2)) {
    throw new Error("Open access must be the only method on a policy 2 session");
  }
  if (session.policyVersion !== undefined && session.policyVersion !== 1 && session.policyVersion !== 2) throw new Error("Unknown session policy");
  assertFits(session.expiresAt, MAX_U64, "The expiry");
  const methods = new Set(session.allowedMethods.map(methodLeaf));
  if (methods.size !== session.allowedMethods.length) throw new Error("A session lists a method twice");
  const messages = new Set(session.allowedMessages.map(messageLeaf));
  if (messages.size !== session.allowedMessages.length) throw new Error("A session lists a kind of message twice");
  if (session.allowedMessages.some((message) => message.typeHash === POOL_CALL_SET_TYPE_HASH)) {
    throw new Error("A session can't list the privacy pool's CallSet message");
  }
  assertFits(session.pool, MAX_ADDRESS, "The pool");
  const tokens = new Set(session.spendingLimits.map((limit) => limit.token));
  if (tokens.size !== session.spendingLimits.length) throw new Error("A session limits a token twice");
  for (const limit of session.spendingLimits) {
    if (session.policyVersion === 2 && limit.period !== 0n) throw new Error("Approval & Send Limits are lifetime totals");
    assertFits(limit.period, MAX_U64, "A spending period");
    u256ToFelts(limit.amount);
  }
  assertFits(session.feeLimit.amount, MAX_U128, "The fee budget");
  assertFits(session.feeLimit.period, MAX_U64, "The fee period");
}

/**
 * The typed data that defines the session's identity. The domain's version is the short string '1' or '2'
 * (0x31 or 0x32), which is what the contract uses: starknet.js reads a bare "1" as the number 1, so it is passed encoded.
 */
export function sessionTypedData(session: Session, chainId: bigint): TypedData {
  assertValid(session);
  return {
    types: SESSION_TYPES,
    primaryType: "Session",
    domain: { name: "OutisAccount.session", version: shortString.encodeShortString(String(session.policyVersion ?? 1)), chainId: toHex(chainId), revision: "1" },
    message: {
      "Expires At": session.expiresAt.toString(),
      "Allowed Methods": toHex(allowedMethodsRoot(session.allowedMethods)),
      "Allowed Messages": toHex(allowedMessagesRoot(session.allowedMessages)),
      "Spending Limits": session.spendingLimits.map((limit) => {
        const [low, high] = u256ToFelts(limit.amount);
        return { Token: toHex(limit.token), Amount: { low: toHex(low), high: toHex(high) }, Period: limit.period.toString() };
      }),
      "Fee Limit": { Amount: session.feeLimit.amount.toString(), Period: session.feeLimit.period.toString() },
      Metadata: session.metadata,
      "Session Key": toHex(session.sessionKey),
      Pool: toHex(session.pool),
    },
  };
}

/** The session's hash on `account`: the session's identity on-chain. */
export function sessionHash(session: Session, chainId: bigint, account: bigint): bigint {
  return typedDataHash(account, sessionTypedData(session, chainId));
}

/** Rebuild the identity from event fields. Only the encoded metadata string is available. */
export function registeredPolicy(session: Omit<Session, "metadata"> & { metadataHash: bigint; hash: bigint }, chainId: bigint, account: bigint): 1 | 2 | undefined {
  // Validate each candidate under its own domain. An Open marker is invalid in v1,
  // and a historical rolling token limit is invalid in v2.
  for (const version of [2, 1] as const) {
    let data: TypedData;
    try {
      data = sessionTypedData({ ...session, metadata: "", policyVersion: version }, chainId);
    } catch {
      continue;
    }
    const values = structValues(data.types, "Session", data.message, "1");
    // structValues starts with the type hash. Metadata follows the fee limit.
    values[6] = session.metadataHash;
    const body = hash.computePoseidonHashOnElements(values);
    const domainHash = structHash(data.types, "StarknetDomain", data.domain, "1");
    const identity = hash.computePoseidonHashOnElements([shortString.encodeShortString("StarkNet Message"), domainHash, account, body]);
    if (BigInt(identity) === session.hash) return version;
  }
  return undefined;
}

function allowedMethodMessage(method: AllowedMethod) {
  return { "Contract Address": toHex(method.contract), selector: toHex(method.selector) };
}

export function methodLeaf(method: AllowedMethod): bigint {
  return structHash(LEAF_TYPES, "Allowed Method", allowedMethodMessage(method), "1");
}

export function messageLeaf(message: AllowedMessage): bigint {
  const value = { "Domain Hash": toHex(message.domainHash), "Type Hash": toHex(message.typeHash) };
  return structHash(LEAF_TYPES, "Allowed Message", value, "1");
}

/** A tree of the leaves, or undefined for none: starknet.js can't build an empty tree. */
function tree(leaves: bigint[]): merkle.MerkleTree | undefined {
  return leaves.length ? new merkle.MerkleTree(leaves.map(toHex), hash.computePoseidonHash) : undefined;
}

/** The root over the leaves; 0 for none, which no proof reaches. */
function root(leaves: bigint[]): bigint {
  return BigInt(tree(leaves)?.root ?? 0n);
}

/** The proof of `leaf` in the tree of `leaves`, or undefined if it isn't one of them. */
function proof(leaves: bigint[], leaf: bigint): bigint[] | undefined {
  const built = tree(leaves);
  if (!built || !leaves.includes(leaf)) return undefined;
  return built.getProof(toHex(leaf)).map(BigInt);
}

export function allowedMethodsRoot(methods: AllowedMethod[]): bigint {
  return root(methods.map(methodLeaf));
}

export function allowedMessagesRoot(messages: AllowedMessage[]): bigint {
  return root(messages.map(messageLeaf));
}

export class MethodNotAllowedError extends Error {
  constructor(readonly call: Call) {
    super(`The session doesn't allow selector ${toHex(call.selector)} on ${toHex(call.to)}`);
    this.name = "MethodNotAllowedError";
  }
}

/** A Merkle proof for each call's method. Throws for a call the session doesn't allow. */
export function sessionProofs(session: Session, calls: Call[], account?: bigint): bigint[][] {
  if (isOpenAccess(session.allowedMethods)) {
    requireCurrentPolicy(session);
    return calls.map(call => {
      if (call.to === account || (call.to === 0n && (calls.length !== 1 || !validBoundedApproval(call, account))) ||
          [...UNSUPPORTED_SESSION_METHODS].some(name => selector(name) === call.selector)) {
        throw new MethodNotAllowedError(call);
      }
      return [];
    });
  }
  const leaves = session.allowedMethods.map(methodLeaf);
  return calls.map((call) => {
    const found = proof(leaves, methodLeaf({ contract: call.to, selector: call.selector }));
    if (!found) throw new MethodNotAllowedError(call);
    return found;
  });
}

export class MessageNotAllowedError extends Error {
  constructor(readonly message_: AllowedMessage) {
    super(`The session doesn't allow messages of type ${toHex(message_.typeHash)} in domain ${toHex(message_.domainHash)}`);
    this.name = "MessageNotAllowedError";
  }
}

/** The Merkle proof that the session allows messages of this kind. Throws if it doesn't. */
export function messageProof(session: Session, message: AllowedMessage): bigint[] {
  const found = proof(session.allowedMessages.map(messageLeaf), messageLeaf(message));
  if (!found) throw new MessageNotAllowedError(message);
  return found;
}

/** SNIP-12 `string` value of the metadata, as the contract stores it in the session. */
export function metadataHash(metadata: string): bigint {
  return encodeValue(SESSION_TYPES, "string", metadata, "1");
}

/** Cairo `Serde` encoding of `Session`. */
export function serializeSession(session: Session): bigint[] {
  assertValid(session);
  return [
    session.expiresAt,
    allowedMethodsRoot(session.allowedMethods),
    allowedMessagesRoot(session.allowedMessages),
    BigInt(session.spendingLimits.length),
    ...session.spendingLimits.flatMap((limit) => [limit.token, ...u256ToFelts(limit.amount), limit.period]),
    session.feeLimit.amount,
    session.feeLimit.period,
    metadataHash(session.metadata),
    session.sessionKey,
    session.pool,
  ];
}

/** The call the owner makes on the agent account to register a session and publish its allowlists. */
export function registerSessionCall(account: bigint, session: Session): Call {
  requireCurrentPolicy(session);
  return {
    to: account,
    selector: selector("register_session_v2"),
    calldata: [
      ...serializeSession(session),
      BigInt(session.allowedMethods.length),
      ...session.allowedMethods.flatMap((method) => [method.contract, method.selector]),
      BigInt(session.allowedMessages.length),
      ...session.allowedMessages.flatMap((message) => [message.domainHash, message.typeHash]),
    ],
  };
}

/** The call the owner makes on the agent account to revoke a session: from then on it works for nothing. */
export function revokeSessionCall(account: bigint, sessionHash: bigint): Call {
  return { to: account, selector: selector("revoke_session"), calldata: [sessionHash] };
}

/** Accept the JSON number or string at the boundary, then always hash revision 1 as a string. */
export function revisionOneMessage(message: TypedData): TypedData {
  const revision: unknown = message?.domain?.revision;
  if (revision !== "1" && revision !== 1) throw new Error("Session messages must use SNIP-12 revision 1");
  if (!message.types || typeof message.types !== "object" || typeof message.primaryType !== "string") {
    throw new Error("Missing message types or primary type");
  }
  return { ...message, domain: { ...message.domain, revision: "1" } };
}

/** A registered session's signature over SNIP-12 revision 1 typed data, for `is_valid_signature`. */
export function sessionMessageSignature(args: {
  session: Session;
  chainId: bigint;
  account: bigint;
  message: TypedData;
  key: SessionKey;
}): bigint[] {
  const { session, chainId, account, key } = args;
  const message = revisionOneMessage(args.message);
  if (key.guid !== session.sessionKey) throw new Error("The session key doesn't match the session");

  const domainHash = structHash(message.types, "StarknetDomain", message.domain, "1");
  const [typeHash, ...fields] = structValues(message.types, message.primaryType, message.message, "1") as [bigint, ...bigint[]];
  const proof = messageProof(session, { domainHash, typeHash });
  const messageHash = typedDataHash(account, message);
  const { signer, r, s } = key.sign(sessionSignedMessageHash(messageHash, sessionHash(session, chainId, account)));
  return [
    ...signaturePrefix(session),
    SESSION_KIND.message,
    ...serializeSession(session),
    0n,
    signer.pubkey,
    r,
    s,
    domainHash,
    typeHash,
    BigInt(fields.length),
    ...fields,
    BigInt(proof.length),
    ...proof,
  ];
}

/**
 * What the session key signs for a transaction or an outside execution: two inputs, the execution's
 * hash and the session's. A message and a private action in the pool sign three inputs instead
 * (`sessionSignedMessageHash`, `sessionPoolHash`).
 */
export function sessionMessageHash(executionHash: bigint, sessionHash: bigint): bigint {
  return BigInt(hash.computePoseidonHashOnElements([executionHash, sessionHash]));
}

/**
 * What the session key signs for a message, for `is_valid_signature`: three inputs, 'message' first,
 * then the message's SNIP-12 hash and the session's. An outside execution's hash is a SNIP-12
 * message hash too, so without 'message' a session's signature on an outside execution would also
 * be its signature on a message, and the other way round. The contract checks this hash since
 * 2026-11-28 (outis-wallet/contracts, DESIGN.md, *Sessions*). Cairo hashes the three with
 * PoseidonTrait, padding included, as `computePoseidonHashOnElements` does.
 */
export function sessionSignedMessageHash(messageHash: bigint, sessionHash: bigint): bigint {
  return BigInt(hash.computePoseidonHashOnElements([SESSION_KIND.message, messageHash, sessionHash]));
}

/**
 * What the session key signs for a private action in its pool: three inputs, 'pool' first, then the
 * action's hash (the hash of the transaction the pool runs) and the session's. Never the two-input
 * hash above, so a signature made for a transaction or a message is not one for the pool.
 */
export function sessionPoolHash(actionHash: bigint, sessionHash: bigint): bigint {
  return BigInt(hash.computePoseidonHashOnElements([SESSION_KIND.pool, actionHash, sessionHash]));
}

/**
 * A registered session's signature over one private action in its pool: `['session', 'pool',
 * SessionPoolToken]`, the session and then its key's signature. `actionHash` is the hash of the
 * transaction the pool runs for the action (a version 3 invoke whose sender is the pool), which is
 * what the pool asks the account about. The account answers it only to that pool, in that pool's own
 * transaction, while the session is registered, unrevoked and unexpired.
 */
export function sessionPoolSignature(args: { session: Session; chainId: bigint; account: bigint; actionHash: bigint; key: SessionKey }): bigint[] {
  const { session, chainId, account, actionHash, key } = args;
  if (session.pool === 0n) throw new Error("The session names no pool");
  if (key.guid !== session.sessionKey) throw new Error("The session key doesn't match the session");
  const { signer, r, s } = key.sign(sessionPoolHash(actionHash, sessionHash(session, chainId, account)));
  return [...signaturePrefix(session), SESSION_KIND.pool, ...serializeSession(session), 0n, signer.pubkey, r, s];
}

export type SessionToken = {
  session: Session;
  /** The session key's signature over `sessionMessageHash`. */
  sessionSignature: SignerSignature;
  proofs: bigint[][];
};

/** The signature of a session invoke or outside execution: `['session', 'transaction']`, then the `SessionToken`. */
export function sessionSignature(token: SessionToken): bigint[] {
  const { signer, r, s } = token.sessionSignature;
  return [
    ...signaturePrefix(token.session),
    SESSION_KIND.transaction,
    ...serializeSession(token.session),
    // SignerSignature::Starknet((signer, signature)): a single signature, without a count
    0n,
    signer.pubkey,
    r,
    s,
    BigInt(token.proofs.length),
    ...token.proofs.flatMap((proof) => [BigInt(proof.length), ...proof]),
  ];
}

/** A session key: a Stark-curve key the agent holds. Whoever holds it can do what its session allows. */
export class SessionKey {
  readonly signer: Signer;
  readonly #privateKey: string;

  private constructor(privateKey: string) {
    this.#privateKey = privateKey;
    this.signer = { pubkey: BigInt(ec.starkCurve.getStarkKey(privateKey)) };
  }

  static generate(): SessionKey {
    return new SessionKey(toHex(bytesToBigInt(ec.starkCurve.utils.randomPrivateKey())));
  }

  static fromPrivateKey(privateKey: string): SessionKey {
    return new SessionKey(privateKey);
  }

  /** What a `Session` names as its key. */
  get guid(): bigint {
    return signerGuid(this.signer);
  }

  sign(hash: bigint): SignerSignature {
    const { r, s } = ec.starkCurve.sign(hash.toString(16), this.#privateKey);
    return { signer: this.signer, r, s };
  }

  /**
   * The secret this key shares with another Stark-curve key (the x coordinate of their product), given
   * that key's compressed public point. What a viewing key code is opened with (pool.ts).
   */
  sharedSecret(publicPoint: Uint8Array): Uint8Array {
    return ec.starkCurve.getSharedSecret(this.#privateKey, publicPoint).slice(1);
  }

  exportPrivateKey(): string {
    return this.#privateKey;
  }
}

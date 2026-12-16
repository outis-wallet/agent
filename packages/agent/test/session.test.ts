import { selector, toHex } from "../src/core/index.ts";
import { ec, hash, shortString, typedData, type TypedData } from "starknet";
import { describe, expect, it } from "vitest";
import {
  MessageNotAllowedError, boundedApprovalCall, OPEN_ACCESS, sessionProofs,
  POOL_CALL_SET_TYPE_HASH,
  SESSION_KIND,
  SESSION_MAGIC,
  SessionKey,
  allowedMessagesRoot,
  allowedMethodsRoot,
  messageLeaf,
  registerSessionCall,
  serializeSession,
  sessionHash,
  sessionMessageHash,
  sessionMessageSignature,
  sessionPoolHash,
  sessionPoolSignature,
  sessionSignature,
  sessionSignedMessageHash,
  type Session,
} from "../src/index.ts";

// The fixture in outis-wallet/contracts' scripts/session-fixture.mjs, which its Cairo tests check the
// class against (tests/test_offchain_hashing.cairo).
const CHAIN_ID = BigInt(shortString.encodeShortString("SN_SEPOLIA"));
const ACCOUNT = 0x1724987234973219347210837402n;
const STRK = 0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938dn;
const METHODS_ROOT = 0x66d68acada7ff08cd8c0d8527a6c3998b2661c648e1b27f1a8733765a8c44d1n;
const MESSAGE_LEAF = 0x58ec4473f55cb382d8a589c2c95d9348efcb59c1f67673d49b81a0d74ddf25dn;
const GAME_DOMAIN = 0x3d8923680917209cbe8fec7b6fe524259e1fdb0162d1b377490d34580c6d92bn;
const GAME_TYPE = 0xd88a9d4412b386c3c7cbac82410db786655dee114866b6dc5db898c6fabbe7n;
const METADATA_HASH = 0x2c0d8a7273b9dd3b667bae46e8e24b44684be35c3fca44e69eb1477958efef3n;
// The STRK20 pool on Sepolia
const POOL = 0x0254a6b2997ef52e9f830ce1f543f6b29768295e8d17e2267d672c552cfe0d91n;
// From the same fixture: the session's hash, and what its key signs for the action or transaction 0x1234
const SESSION_HASH = 0x72415ec9a05f04e29e84fb1ae1bb88533557e8b8a51c9863be24a9937f62356n;
const POOL_SIGNED_HASH = 0x7a831b66fc597074472ec08855582c935159c5ec270d2d3c69be5b2a143289an;
const TRANSACTION_SIGNED_HASH = 0x6810a48b8c44cd01a407dc0fcf2d5869f696a8a6263b55694afe010e580610cn;
// What its key signs for a message of hash 0x1234, 'message' first (since 2026-11-28)
const MESSAGE_SIGNED_HASH = 0x5a0c5fddfdab82fa7a742cc03ab08a0f2665e074072dec63f4fb388e79b222dn;

const game: TypedData = {
  types: {
    StarknetDomain: [
      { name: "name", type: "shortstring" },
      { name: "version", type: "shortstring" },
      { name: "chainId", type: "shortstring" },
      { name: "revision", type: "shortstring" },
    ],
    Game: [
      { name: "game", type: "shortstring" },
      { name: "game_id", type: "felt" },
      { name: "context", type: "felt" },
    ],
  },
  primaryType: "Game",
  domain: { name: "arbiter", version: "1", chainId: "SN_SEPOLIA", revision: "1" },
  message: { game: "go", game_id: "0x1234", context: "0x5678" },
};

const session: Session = {
  policyVersion: 2,
  expiresAt: 1900000000n,
  allowedMethods: [
    { contract: STRK, selector: selector("transfer") },
    { contract: 0x123n, selector: selector("set_number") },
  ],
  allowedMessages: [{ domainHash: GAME_DOMAIN, typeHash: GAME_TYPE }],
  spendingLimits: [
    { token: STRK, amount: 100000000000000000000n, period: 0n },
    { token: 0x456n, amount: (1n << 128n) + 5n, period: 0n },
  ],
  feeLimit: { amount: 2000000000000000000n, period: 86400n },
  metadata: '{"agent":"Claude Code"}',
  sessionKey: 0xabcn,
  pool: POOL,
};

// Cairo Session's field order, including u256 low/high limbs and a single u128 fee amount.
const serialized = [
  1900000000n,
  METHODS_ROOT,
  MESSAGE_LEAF,
  2n,
  STRK, 100000000000000000000n, 0n, 0n,
  0x456n, 5n, 1n, 0n,
  2000000000000000000n, 86400n,
  METADATA_HASH,
  0xabcn,
  POOL,
];

describe("session fixture", () => {
  it("matches the methods root, message leaf and session hash checked in Cairo", () => {
    expect(allowedMethodsRoot(session.allowedMethods)).toBe(METHODS_ROOT);
    expect(messageLeaf(session.allowedMessages[0]!)).toBe(MESSAGE_LEAF);
    // outis-wallet/contracts, tests/test_offchain_hashing.cairo, session_hash_matches_starknet_js
    expect(sessionHash(session, CHAIN_ID, ACCOUNT)).toBe(SESSION_HASH);
    const legacy = { ...session, policyVersion: 1 as const, spendingLimits: session.spendingLimits.map((l,i) => i ? l : {...l, period: 86400n}) };
    expect(sessionHash(legacy, CHAIN_ID, ACCOUNT)).toBe(0x15372bd8d12d9beb4fc2c87404a52ca453df7ffb982318b0388dc534ee2954en);
    expect(() => registerSessionCall(ACCOUNT, legacy)).toThrow(/Legacy/);
  });

  it("gives a session another hash for another pool, and for none", () => {
    const hashes = [POOL, POOL + 1n, 0n].map((pool) => sessionHash({ ...session, pool }, CHAIN_ID, ACCOUNT));
    expect(new Set(hashes).size).toBe(3);
  });

  it("signs the hashes the contract verifies for the pool, a message and a transaction", () => {
    // session_signed_hashes_match_starknet_js in the same Cairo test file
    expect(sessionPoolHash(0x1234n, SESSION_HASH)).toBe(POOL_SIGNED_HASH);
    expect(sessionSignedMessageHash(0x1234n, SESSION_HASH)).toBe(MESSAGE_SIGNED_HASH);
    expect(sessionMessageHash(0x1234n, SESSION_HASH)).toBe(TRANSACTION_SIGNED_HASH);
  });

  it("serializes the complete session in Cairo field order", () => {
    expect(serializeSession(session)).toEqual(serialized);
  });

  it("builds the registration call with counted method and message lists", () => {
    expect(registerSessionCall(ACCOUNT, session)).toEqual({
      to: ACCOUNT,
      selector: selector("register_session_v2"),
      calldata: [
        ...serialized,
        2n,
        STRK, selector("transfer"),
        0x123n, selector("set_number"),
        1n,
        GAME_DOMAIN, GAME_TYPE,
      ],
    });
  });

  it("encodes empty allowlists and spending limits as zero counts and roots", () => {
    const empty = { ...session, allowedMethods: [], allowedMessages: [], spendingLimits: [] };
    const encoded = [1900000000n, 0n, 0n, 0n, 2000000000000000000n, 86400n, METADATA_HASH, 0xabcn, POOL];
    expect(serializeSession(empty)).toEqual(encoded);
    expect(registerSessionCall(ACCOUNT, empty).calldata).toEqual([...encoded, 0n, 0n]);
  });

  it("refuses a session that lists the privacy pool's CallSet message, under any domain", () => {
    // The type hash from the pool's types, by starknet.js: not from the string this package hashes
    const types = {
      StarknetDomain: game.types.StarknetDomain!,
      CallSet: [{ name: "Calls", type: "Call*" }, { name: "AdditionalData", type: "felt*" }],
      Call: [{ name: "To", type: "ContractAddress" }, { name: "Selector", type: "selector" }, { name: "Calldata", type: "felt*" }],
    };
    expect(POOL_CALL_SET_TYPE_HASH).toBe(BigInt(typedData.getTypeHash(types, "CallSet", "1" as never)));
    for (const domainHash of [GAME_DOMAIN, 0x1n]) {
      const listed = { ...session, allowedMessages: [...session.allowedMessages, { domainHash, typeHash: POOL_CALL_SET_TYPE_HASH }] };
      expect(() => serializeSession(listed)).toThrow("CallSet");
      expect(() => sessionHash(listed, CHAIN_ID, ACCOUNT)).toThrow("CallSet");
      expect(() => registerSessionCall(ACCOUNT, listed)).toThrow("CallSet");
    }
  });

  it("refuses a pool that is no address", () => {
    expect(() => serializeSession({ ...session, pool: 1n << 251n })).toThrow("The pool is out of range");
    expect(() => serializeSession({ ...session, pool: -1n })).toThrow("The pool is out of range");
  });
});

describe("session pool signatures", () => {
  const privateKey = "0x12345";
  const key = SessionKey.fromPrivateKey(privateKey);
  const registered = { ...session, sessionKey: key.guid };
  const args = { session: registered, chainId: CHAIN_ID, account: ACCOUNT, actionHash: 0x1234n, key };
  const identity = sessionHash(registered, CHAIN_ID, ACCOUNT);
  const verifies = (signature: bigint[], signed: bigint) => {
    const [r, s] = signature.slice(-2);
    return ec.starkCurve.verify(new ec.starkCurve.Signature(r!, s!), signed.toString(16), ec.starkCurve.getPublicKey(privateKey));
  };

  it("is ['session', 'pool'], the session, then the key's signature over the three-input hash", () => {
    const signature = sessionPoolSignature(args);
    expect(signature.slice(0, 3)).toEqual([BigInt(shortString.encodeShortString("session")), 0x7632n, BigInt(shortString.encodeShortString("pool"))]);
    expect(signature.slice(3, 20)).toEqual(serializeSession(registered));
    expect(signature.slice(20, 22)).toEqual([0n, key.signer.pubkey]);
    expect(signature).toHaveLength(24);
    expect(verifies(signature, sessionPoolHash(0x1234n, identity))).toBe(true);
    // Not what the key signs for a transaction or a message of the same hash, nor for another action or session
    expect(verifies(signature, sessionMessageHash(0x1234n, identity))).toBe(false);
    expect(verifies(signature, sessionPoolHash(0x1235n, identity))).toBe(false);
    expect(verifies(signature, sessionPoolHash(0x1234n, identity + 1n))).toBe(false);
  });

  it("refuses a session that names no pool, and a key that isn't the session's", () => {
    expect(() => sessionPoolSignature({ ...args, session: { ...registered, pool: 0n } })).toThrow("The session names no pool");
    expect(() => sessionPoolSignature({ ...args, key: SessionKey.fromPrivateKey("0x54321") })).toThrow("The session key doesn't match the session");
  });

  // 200 rounds of signing and verifying take about 5 s, vitest's default limit, so it gets its own.
  it("never signs for one kind what it signs for another, over any hash", () => {
    // One session and one hash under all three kinds: the tags differ pairwise, and the key's signature
    // for the pool is over another felt than its signature for a transaction or a message of that hash.
    for (let round = 0; round < 200; round++) {
      const actionHash = BigInt(hash.computePoseidonHashOnElements([BigInt(round), 0x706f6f6cn]));
      const pool = sessionPoolSignature({ ...args, actionHash });
      const transaction = sessionSignature({ session: registered, sessionSignature: key.sign(sessionMessageHash(actionHash, identity)), proofs: [] });
      expect(pool[0]).toBe(SESSION_MAGIC);
      expect(transaction[0]).toBe(SESSION_MAGIC);
      expect([pool[2], transaction[2]]).toEqual([SESSION_KIND.pool, SESSION_KIND.transaction]);
      expect(sessionPoolHash(actionHash, identity)).not.toBe(sessionMessageHash(actionHash, identity));
      expect(verifies(pool, sessionMessageHash(actionHash, identity))).toBe(false);
      expect(verifies(transaction.slice(0, -1), sessionPoolHash(actionHash, identity))).toBe(false);
      // A message of that hash signs a third value. An outside execution's hash is a message hash
      // too, so its signature (a transaction's) must never be the message's, nor the pool's.
      const signedMessage = sessionSignedMessageHash(actionHash, identity);
      expect(new Set([signedMessage, sessionMessageHash(actionHash, identity), sessionPoolHash(actionHash, identity)]).size).toBe(3);
      expect(verifies(transaction.slice(0, -1), signedMessage)).toBe(false);
      expect(verifies(pool, signedMessage)).toBe(false);
      // A transaction's token under the pool's tag is one felt longer than a pool token (its proofs' count)
      expect(transaction.length).toBe(pool.length + 1);
    }
    expect(new Set(Object.values(SESSION_KIND)).size).toBe(3);
  }, 30_000);
});

describe("session message signatures", () => {
  // A made-up key for these tests only.
  const privateKey = "0x12345";
  const key = SessionKey.fromPrivateKey(privateKey);
  const registered = { ...session, sessionKey: key.guid };
  const args = { session: registered, chainId: CHAIN_ID, account: ACCOUNT, message: game, key };

  it("encodes the message token and signs the hash the contract verifies", () => {
    const signature = sessionMessageSignature(args);
    expect(signature.slice(0, 3)).toEqual([BigInt(shortString.encodeShortString("session")), 0x7632n, BigInt(shortString.encodeShortString("message"))]);
    expect(signature.slice(3, 20)).toEqual([...serialized.slice(0, -2), key.guid, POOL]);
    const [variant, pubkey, r, s] = signature.slice(20, 24);
    expect(variant).toBe(0n);
    expect(pubkey).toBe(key.signer.pubkey);
    expect(signature.slice(24)).toEqual([GAME_DOMAIN, GAME_TYPE, 3n, 0x676fn, 0x1234n, 0x5678n, 0n]);

    // Rebuild the hashes from the token, as Cairo does, and verify the actual ECDSA signature.
    const structHash = hash.computePoseidonHashOnElements([signature[25]!, ...signature.slice(27, 30)]);
    const messageHash = hash.computePoseidonHashOnElements([
      shortString.encodeShortString("StarkNet Message"), signature[24]!, ACCOUNT, structHash,
    ]);
    expect(messageHash).toBe(typedData.getMessageHash(game, toHex(ACCOUNT)));
    const identity = sessionHash(registered, CHAIN_ID, ACCOUNT);
    const kind = shortString.encodeShortString("message");
    const signed = hash.computePoseidonHashOnElements([kind, messageHash, identity]);
    const publicKey = ec.starkCurve.getPublicKey(privateKey);
    const starkSignature = new ec.starkCurve.Signature(r!, s!);
    expect(ec.starkCurve.verify(starkSignature, signed, publicKey)).toBe(true);
    // Not what the key signs for a transaction or an outside execution of the same hash, nor for another session
    expect(ec.starkCurve.verify(starkSignature, hash.computePoseidonHashOnElements([messageHash, identity]), publicKey)).toBe(false);
    expect(ec.starkCurve.verify(starkSignature, hash.computePoseidonHash(messageHash, identity), publicKey)).toBe(false);
    expect(ec.starkCurve.verify(starkSignature, hash.computePoseidonHashOnElements([kind, messageHash, identity + 1n]), publicKey)).toBe(false);
  });

  it("includes a counted Merkle proof when more than one message kind is allowed", () => {
    const other = { domainHash: 0x111n, typeHash: 0x222n };
    const multiple = { ...registered, allowedMessages: [...registered.allowedMessages, other] };
    const signature = sessionMessageSignature({ ...args, session: multiple });
    const sibling = messageLeaf(other);
    expect(signature.slice(30)).toEqual([1n, sibling]);
    const [left, right] = MESSAGE_LEAF < sibling ? [MESSAGE_LEAF, sibling] : [sibling, MESSAGE_LEAF];
    expect(BigInt(hash.computePoseidonHash(left, right))).toBe(signature[5]);
    expect(signature[5]).toBe(allowedMessagesRoot(multiple.allowedMessages));
  });

  it.each([
    { ...game, domain: { ...game.domain, name: "another protocol" } },
    { ...game, primaryType: "Other", types: { ...game.types, Other: game.types.Game! } },
  ])("refuses a message outside the allowed domain and type", (message) => {
    expect(() => sessionMessageSignature({ ...args, message })).toThrow(MessageNotAllowedError);
  });

  it("refuses a key that does not belong to the session", () => {
    expect(() => sessionMessageSignature({ ...args, key: SessionKey.fromPrivateKey("0x54321") })).toThrow(
      "The session key doesn't match the session",
    );
  });

  it.each(["0", undefined])("refuses legacy typed data (revision %s)", (revision) => {
    const message = { ...game, domain: { ...game.domain, revision } };
    expect(() => sessionMessageSignature({ ...args, message })).toThrow("SNIP-12 revision 1");
  });
});

it("commits Open access separately from empty or restricted methods", () => {
  const open = { ...session, allowedMethods: [OPEN_ACCESS] };
  const empty = { ...session, allowedMethods: [] };
  const call = { to: 0xcafen, selector: selector("play"), calldata: [7n] };
  expect(allowedMethodsRoot(open.allowedMethods)).toBe(0x3cbe2d500db5d4f79ba78c6a1c5c27f36ea517ca619cf964a7f70b35b24e071n);
  expect(sessionHash(open, CHAIN_ID, ACCOUNT)).not.toBe(sessionHash(empty, CHAIN_ID, ACCOUNT));
  expect(sessionProofs(open, [call, { ...call, to: 99n }])).toEqual([[], []]);
  expect(() => sessionProofs(empty, [call])).toThrow();
  expect(() => serializeSession({ ...open, policyVersion: 1 })).toThrow(/policy 2/);
  expect(() => sessionProofs(session, [call])).toThrow();
  expect(() => sessionProofs(open, [{ ...call, selector: selector("approve") }])).toThrow();
  expect(() => serializeSession({ ...open, allowedMethods: [OPEN_ACCESS, ...session.allowedMethods] })).toThrow(/only method/);
});

it("checks a standalone Open grant and its inner action before producing proofs", () => {
  const open = { ...session, allowedMethods: [OPEN_ACCESS] };
  const grant = boundedApprovalCall({ token: toHex(STRK), amount: "12", spender: "0x1234", entrypoint: "buy", calldata: ["0x42"] });
  expect(sessionProofs(open, [grant], ACCOUNT)).toEqual([[]]);
  expect(() => sessionProofs(open, [grant], 0x1234n)).toThrow();
  expect(() => sessionProofs(open, [grant, grant], ACCOUNT)).toThrow();
  expect(() => sessionProofs(open, [{ ...grant, selector: 1n }], ACCOUNT)).toThrow();
  for (const [at, value] of [[0, 0n], [1, 0n], [2, 0n], [3, 1n << 128n], [4, STRK], [5, selector("transfer")],
    [5, selector("approve")], [5, selector("transfer_from")], [6, 2n]] as const) {
    const calldata = [...grant.calldata];
    calldata[at] = value;
    const call = { ...grant, calldata, selector: BigInt(hash.computePoseidonHashOnElements(calldata)) };
    expect(() => sessionProofs(open, [call], ACCOUNT)).toThrow();
  }
});

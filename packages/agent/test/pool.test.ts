import { selector, toHex } from "../src/core/index.ts";
import { ec, hash, shortString, transaction, type constants } from "starknet";
import { describe, expect, it } from "vitest";
import {
  SessionKey,
  isProverUrl,
  openViewingKey,
  poolActionHash,
  sealViewingKey,
  sessionHash,
  sessionPoolHash,
  sessionPoolSigner,
  viewingPublicKey,
  type PoolCall,
  type PoolTransactionDetails,
  type Session,
} from "../src/index.ts";

const CHAIN_ID = BigInt(shortString.encodeShortString("SN_SEPOLIA"));
const ACCOUNT = 0x7717e1b9b2b7030c8a3bd3bfce5af5c1865bc6de9f0b554e56b08bfd6e206cfn;
const POOL = 0x0254a6b2997ef52e9f830ce1f543f6b29768295e8d17e2267d672c552cfe0d91n;
const context = { chainId: CHAIN_ID, account: ACCOUNT, pool: POOL };
// Made-up keys for these tests only.
const key = SessionKey.fromPrivateKey("0x12345");
const VIEWING_KEY = 0x6f757469732f76696577696e67n;
const PROVER = "https://prover.example/sepolia";

describe("a viewing key sealed to a session key", () => {
  it("opens with that session key, for the account, pool and chain it was sealed for", async () => {
    const code = await sealViewingKey({ viewingKey: VIEWING_KEY, prover: PROVER, sessionPubkey: key.signer.pubkey, context });
    expect(code).toMatch(/^outis-vk1\.[A-Za-z0-9_-]+$/);
    expect(await openViewingKey(code, { key, context })).toEqual({ viewingKey: VIEWING_KEY, prover: PROVER });
  });

  it("is another code each time, and never shows the key", async () => {
    const codes = await Promise.all(Array.from({ length: 5 }, () => sealViewingKey({ viewingKey: VIEWING_KEY, prover: PROVER, sessionPubkey: key.signer.pubkey, context })));
    expect(new Set(codes).size).toBe(5);
    for (const code of codes) expect(Buffer.from(code.slice(10), "base64url").toString("hex")).not.toContain(VIEWING_KEY.toString(16));
  });

  it("opens for random keys, sessions and contexts, and only for the ones it was sealed with", async () => {
    for (let round = 0; round < 40; round++) {
      const session = SessionKey.generate();
      // Below half the order, as the pool takes a viewing key
      const viewingKey = (BigInt(`0x${Buffer.from(ec.starkCurve.utils.randomPrivateKey()).toString("hex")}`) % (ec.starkCurve.CURVE.n / 2n - 1n)) + 1n;
      const sealedFor = { chainId: CHAIN_ID + BigInt(round % 2), account: BigInt(round) * 7919n + 1n, pool: POOL + BigInt(round) };
      const code = await sealViewingKey({ viewingKey, prover: PROVER, sessionPubkey: session.signer.pubkey, context: sealedFor });
      expect((await openViewingKey(code, { key: session, context: sealedFor })).viewingKey).toBe(viewingKey);
      await expect(openViewingKey(code, { key: SessionKey.generate(), context: sealedFor })).rejects.toThrow("doesn't open");
    }
  });

  it.each([
    ["another chain", { ...context, chainId: CHAIN_ID + 1n }],
    ["another account", { ...context, account: ACCOUNT + 1n }],
    ["another pool", { ...context, pool: POOL + 1n }],
  ])("doesn't open for %s", async (_, other) => {
    const code = await sealViewingKey({ viewingKey: VIEWING_KEY, prover: PROVER, sessionPubkey: key.signer.pubkey, context });
    await expect(openViewingKey(code, { key, context: other })).rejects.toThrow("doesn't open");
  });

  it("doesn't open with any one byte changed, cut short, or with more after it", async () => {
    const code = await sealViewingKey({ viewingKey: VIEWING_KEY, prover: PROVER, sessionPubkey: key.signer.pubkey, context });
    const raw = Buffer.from(code.slice(10), "base64url");
    const recode = (bytes: Uint8Array) => `outis-vk1.${Buffer.from(bytes).toString("base64url")}`;
    expect((await openViewingKey(recode(raw), { key, context })).viewingKey).toBe(VIEWING_KEY);
    for (let index = 0; index < raw.length; index++) {
      const changed = Uint8Array.from(raw);
      changed[index] = changed[index]! ^ 1;
      await expect(openViewingKey(recode(changed), { key, context }), `byte ${index}`).rejects.toThrow();
    }
    await expect(openViewingKey(recode(raw.subarray(0, -1)), { key, context })).rejects.toThrow("doesn't open");
    await expect(openViewingKey(recode(Buffer.concat([raw, Buffer.from([0])])), { key, context })).rejects.toThrow("doesn't open");
  });

  it.each(["", "outis-vk1.", "outis-vk2.AAAA", "not a code", "outis-vk1.****", "outis-vk1.AAAAA", `outis-vk1.${"A".repeat(108)}`, `outis-vk1.${"A".repeat(160)}`])("refuses what isn't a code: %j", async (code) => {
    await expect(openViewingKey(code, { key, context })).rejects.toThrow(/Not a viewing key code|doesn't open/);
  });

  it("carries the prover's address, which only an https one or one on this machine can be", async () => {
    for (const prover of ["https://rpc.example/prove", "http://127.0.0.1:3002", "http://localhost:3002/x"]) {
      const code = await sealViewingKey({ viewingKey: VIEWING_KEY, prover, sessionPubkey: key.signer.pubkey, context });
      expect((await openViewingKey(code, { key, context })).prover).toBe(prover);
    }
    for (const prover of ["http://prover.example/", "ftp://prover.example/", "prover.example", "", "https://user:secret@prover.example/", `https://prover.example/${"a".repeat(300)}`]) {
      await expect(sealViewingKey({ viewingKey: VIEWING_KEY, prover, sessionPubkey: key.signer.pubkey, context })).rejects.toThrow("Not a prover's address");
      expect(isProverUrl(prover)).toBe(false);
    }
  });

  it("refuses to seal what is no viewing key", async () => {
    // The pool takes a key below half the curve's order and no other (PRIVATE_KEY_NOT_CANONICAL)
    const half = ec.starkCurve.CURVE.n / 2n;
    await expect(sealViewingKey({ viewingKey: half - 1n, prover: PROVER, sessionPubkey: key.signer.pubkey, context })).resolves.toMatch(/^outis-vk1\./);
    for (const viewingKey of [0n, -1n, half, half + 1n, ec.starkCurve.CURVE.n, 1n << 252n]) {
      await expect(sealViewingKey({ viewingKey, prover: PROVER, sessionPubkey: key.signer.pubkey, context })).rejects.toThrow("Not a viewing key");
    }
  });

  it("has the public part the pool keeps for the account", () => {
    expect(viewingPublicKey(VIEWING_KEY)).toBe(BigInt(ec.starkCurve.getStarkKey(toHex(VIEWING_KEY))));
  });
});

describe("a session's signature for a private action", () => {
  const session: Session = {
    policyVersion: 2,
    expiresAt: 1900000000n,
    allowedMethods: [],
    allowedMessages: [],
    spendingLimits: [],
    feeLimit: { amount: 0n, period: 0n },
    metadata: "pool test",
    sessionKey: key.guid,
    pool: POOL,
  };
  const calls: PoolCall[] = [{ contractAddress: toHex(POOL), entrypoint: "compile_actions", calldata: [toHex(ACCOUNT), "0x777", "0x1", "0x5", "0xaaa", "0x5"] }];
  const details: PoolTransactionDetails = {
    walletAddress: toHex(POOL),
    chainId: toHex(CHAIN_ID),
    nonce: 0n,
    version: "0x3",
    tip: 0n,
    resourceBounds: {
      l1_gas: { max_amount: 0n, max_price_per_unit: 0n },
      l2_gas: { max_amount: 1_000_000_000n, max_price_per_unit: 0n },
      l1_data_gas: { max_amount: 0n, max_price_per_unit: 0n },
    },
    paymasterData: [],
    accountDeploymentData: [],
  };
  const args = { pool: POOL, chainId: CHAIN_ID, account: ACCOUNT, calls, details };
  /** The hash as starknet.js computes it from the same call and details, the way the Sepolia spikes signed. */
  const byStarknetJs = (c: PoolCall[], d: PoolTransactionDetails) =>
    BigInt(
      hash.calculateInvokeTransactionHash({
        senderAddress: toHex(POOL),
        version: "0x3",
        compiledCalldata: transaction.getExecuteCalldata(c, "1"),
        chainId: d.chainId as constants.StarknetChainId,
        nonce: d.nonce,
        accountDeploymentData: [],
        nonceDataAvailabilityMode: 0,
        feeDataAvailabilityMode: 0,
        resourceBounds: d.resourceBounds as never,
        tip: 0n,
        paymasterData: [],
      }),
    );

  it("is over the hash of the pool's own transaction, as starknet.js computes it", () => {
    expect(poolActionHash(args)).toBe(byStarknetJs(calls, details));
    for (let round = 0; round < 50; round++) {
      const felt = () => toHex(BigInt(hash.computePoseidonHashOnElements([BigInt(round), BigInt(Math.floor(Math.random() * 1e9))])));
      const varied: PoolCall[] = [{ ...calls[0]!, calldata: [toHex(ACCOUNT), ...Array.from({ length: round % 7 }, felt)] }];
      const bounds = { ...details.resourceBounds, l2_gas: { max_amount: BigInt(round) * 1000n, max_price_per_unit: 0n } };
      const other = { ...details, nonce: BigInt(round % 3), resourceBounds: bounds };
      expect(poolActionHash({ ...args, calls: varied, details: other })).toBe(byStarknetJs(varied, other));
    }
  });

  it("is the same with the data availability modes named as L1", () => {
    expect(poolActionHash({ ...args, details: { ...details, nonceDataAvailabilityMode: "L1", feeDataAvailabilityMode: "L1" } })).toBe(poolActionHash(args));
  });

  it("is the session's pool signature of that hash", async () => {
    const signature = await sessionPoolSigner({ session, chainId: CHAIN_ID, account: ACCOUNT, key, viewingKey: 0x777n }).signTransaction(calls, details);
    expect(signature.slice(0, 3).map(BigInt)).toEqual([BigInt(shortString.encodeShortString("session")), 0x7632n, BigInt(shortString.encodeShortString("pool"))]);
    const [r, s] = signature.slice(-2).map(BigInt);
    const signed = sessionPoolHash(poolActionHash(args), sessionHash(session, CHAIN_ID, ACCOUNT));
    expect(ec.starkCurve.verify(new ec.starkCurve.Signature(r!, s!), signed.toString(16), ec.starkCurve.getPublicKey("0x12345"))).toBe(true);
  });

  it.each<[string, Partial<typeof args>]>([
    ["two calls", { calls: [calls[0]!, calls[0]!] }],
    ["no call", { calls: [] }],
    ["a call on another contract", { calls: [{ ...calls[0]!, contractAddress: toHex(POOL + 1n) }] }],
    ["another entry point of the pool", { calls: [{ ...calls[0]!, entrypoint: "apply_actions" }] }],
    ["another account's action", { calls: [{ ...calls[0]!, calldata: [toHex(ACCOUNT + 1n), "0x777"] }] }],
    ["no calldata", { calls: [{ ...calls[0]!, calldata: [] }] }],
    ["another sender", { details: { ...details, walletAddress: toHex(ACCOUNT) } }],
    ["another chain", { details: { ...details, chainId: toHex(CHAIN_ID + 1n) } }],
    ["a query version", { details: { ...details, version: "0x100000000000000000000000000000003" } }],
    ["a tip", { details: { ...details, tip: 1n } }],
    ["paymaster data", { details: { ...details, paymasterData: ["0x1"] } }],
    ["deployment data", { details: { ...details, accountDeploymentData: ["0x1"] } }],
    ["a nonce kept on L2", { details: { ...details, nonceDataAvailabilityMode: "L2" } }],
    ["fee data kept on L2", { details: { ...details, feeDataAvailabilityMode: 1 } }],
    ["a resource it doesn't know", { details: { ...details, resourceBounds: { ...details.resourceBounds, l3_gas: { max_amount: 0n, max_price_per_unit: 0n } } } }],
    ["a felt of the calldata at the field's prime", { calls: [{ ...calls[0]!, calldata: [toHex(ACCOUNT), toHex(2n ** 251n + 17n * 2n ** 192n + 1n)] }] }],
    ["an empty felt in the calldata", { calls: [{ ...calls[0]!, calldata: [toHex(ACCOUNT), ""] }] }],
    ["a resource amount past 64 bits", { details: { ...details, resourceBounds: { ...details.resourceBounds, l2_gas: { max_amount: 1n << 64n, max_price_per_unit: 0n } } } }],
    ["a resource price past 128 bits", { details: { ...details, resourceBounds: { ...details.resourceBounds, l2_gas: { max_amount: 0n, max_price_per_unit: 1n << 128n } } } }],
    ["a resource missing", { details: { ...details, resourceBounds: { l1_gas: details.resourceBounds.l1_gas!, l2_gas: details.resourceBounds.l2_gas! } } }],
  ])("is refused for %s", async (_, change) => {
    const changed = { ...args, ...change };
    expect(() => poolActionHash(changed)).toThrow();
    await expect(sessionPoolSigner({ session, chainId: CHAIN_ID, account: ACCOUNT, key, viewingKey: 0x777n }).signTransaction(changed.calls, changed.details)).rejects.toThrow();
  });

  it("is never made for a registration of the account, nor with another viewing key than the account's", async () => {
    const signer = sessionPoolSigner({ session, chainId: CHAIN_ID, account: ACCOUNT, key, viewingKey: 0x777n });
    // SetViewingKey is the first variant, and the pool takes it only as the first action
    const registers: PoolCall[] = [{ ...calls[0]!, calldata: [toHex(ACCOUNT), "0x777", "0x2", "0x0", "0x1", "0x5", "0xaaa", "0x5"] }];
    await expect(signer.signTransaction(registers, details)).rejects.toThrow("never registers");
    await expect(signer.signTransaction([{ ...calls[0]!, calldata: [toHex(ACCOUNT), "0x777"] }], details)).rejects.toThrow("never registers");
    const otherKey: PoolCall[] = [{ ...calls[0]!, calldata: [toHex(ACCOUNT), "0x778", "0x1", "0x5", "0xaaa", "0x5"] }];
    await expect(signer.signTransaction(otherKey, details)).rejects.toThrow("viewing key");
    await expect(sessionPoolSigner({ session, chainId: CHAIN_ID, account: ACCOUNT, key, viewingKey: 0x778n }).signTransaction(calls, details)).rejects.toThrow("viewing key");
  });

  it("is made for the pool the session names, whatever pool a transaction says it is of", async () => {
    const other = toHex(POOL + 1n);
    const elsewhere: PoolCall[] = [{ ...calls[0]!, contractAddress: other }];
    await expect(sessionPoolSigner({ session, chainId: CHAIN_ID, account: ACCOUNT, key, viewingKey: 0x777n }).signTransaction(elsewhere, { ...details, walletAddress: other })).rejects.toThrow("session's pool");
  });

  it("is never made for a session that names no pool", () => {
    expect(() => sessionPoolSigner({ session: { ...session, pool: 0n }, chainId: CHAIN_ID, account: ACCOUNT, key, viewingKey: 0x777n })).toThrow("The session names no pool");
  });

  it("names compile_actions by its selector", () => {
    expect(selector("compile_actions")).toBe(BigInt(hash.getSelectorFromName("compile_actions")));
  });
});

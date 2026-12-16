import { Rpc, STRK, invokeTransactionHash, selector, toHex, transferCall, type RawFeeEstimate } from "../src/core/index.ts";
import { describe, expect, it, vi } from "vitest";
import { AGENT_ACCOUNT_CLASS_HASH, SessionKey, prepareSessionInvoke, serializeSession, submitSessionInvoke, type Session } from "../src/index.ts";

const key = SessionKey.fromPrivateKey("0x12345");
const session: Session = {
  policyVersion: 2,
  expiresAt: 1900000000n,
  allowedMethods: [{ contract: STRK.address, selector: selector("transfer") }],
  allowedMessages: [],
  spendingLimits: [],
  feeLimit: { amount: 1000000n, period: 0n },
  metadata: "transaction test",
  sessionKey: key.guid,
  pool: 0n,
};
const args = {
  chainId: 0x534e5f5345504f4c4941n, sender: 0x123n, session, signer: key.signer, calls: [transferCall(STRK, 0x456n, 1n)],
};
const estimate: RawFeeEstimate = {
  l1_gas_consumed: "100", l1_gas_price: "10",
  l2_gas_consumed: "2", l2_gas_price: "3",
  l1_data_gas_consumed: "20", l1_data_gas_price: "7",
  overall_fee: "1146", unit: "FRI",
};

function fixture() {
  const rpc = new Rpc("http://unused.invalid");
  vi.spyOn(rpc, "classHashAt").mockResolvedValue(AGENT_ACCOUNT_CLASS_HASH);
  vi.spyOn(rpc, "nonce").mockResolvedValue(7n);
  const estimation = vi.spyOn(rpc, "estimateFee").mockResolvedValue(estimate);
  return { rpc, estimation };
}

describe("session invokes", () => {
  it("estimates with a placeholder token and includes the nonzero validation fee write before adding 15%", async () => {
    const { rpc, estimation } = fixture();
    estimation.mockResolvedValueOnce(estimate).mockResolvedValueOnce({ ...estimate, l1_data_gas_consumed: "24", overall_fee: "1174" });
    const prepared = await prepareSessionInvoke(rpc, args);
    expect(prepared.bounds).toEqual({
      l1Gas: { maxAmount: 115n, maxPricePerUnit: 12n },
      l2Gas: { maxAmount: 3n, maxPricePerUnit: 4n },
      l1DataGas: { maxAmount: 28n, maxPricePerUnit: 9n },
    });
    expect(prepared.fee).toEqual({ estimated: 1174n, max: 1644n });
    expect(prepared.hash).toBe(invokeTransactionHash(prepared));
    expect(estimation).toHaveBeenCalledTimes(2);
    const [first] = estimation.mock.calls[0]!;
    expect(first).toMatchObject({ type: "INVOKE", version: "0x100000000000000000000000000000003", nonce: "0x7", sender_address: "0x123" });
    // The three tags and the serialized session are followed directly by the placeholder [0, pubkey, 1, 1].
    expect((first.signature as string[]).slice(3 + serializeSession(session).length, -2).map(BigInt)).toEqual([
      0n, key.signer.pubkey, 1n, 1n,
    ]);
    // The second estimate names the first's amounts at 1 fri a unit: enough for validation to charge the
    // session something, and so write its fee counter, whatever amount of gas the node estimates with.
    expect(estimation.mock.calls[1]![0].resource_bounds).toEqual({
      l1_gas: { max_amount: "0x73", max_price_per_unit: "0x1" },
      l2_gas: { max_amount: "0x3", max_price_per_unit: "0x1" },
      l1_data_gas: { max_amount: "0x17", max_price_per_unit: "0x1" },
    });
  });

  it("carries a proof in both estimates, in the hash and in what is submitted", async () => {
    const { rpc, estimation } = fixture();
    const proof = { data: "cHJvb2Y=", facts: [1n, 2n, 3n] };
    const prepared = await prepareSessionInvoke(rpc, { ...args, proof });
    for (const [estimated] of estimation.mock.calls) expect(estimated).toMatchObject({ proof: "cHJvb2Y=", proof_facts: ["0x1", "0x2", "0x3"] });
    // The facts are part of what is signed: without them, or with others, the hash is another
    const plain = await prepareSessionInvoke(rpc, args);
    expect(prepared.hash).not.toBe(plain.hash);
    expect(prepared.hash).toBe(invokeTransactionHash(prepared));
    expect((await prepareSessionInvoke(rpc, { ...args, proof: { ...proof, facts: [1n, 2n, 4n] } })).hash).not.toBe(prepared.hash);
    const submit = vi.spyOn(rpc, "addInvokeTransaction").mockResolvedValue(prepared.hash);
    await submitSessionInvoke(rpc, prepared, key);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ proof: "cHJvb2Y=", proof_facts: ["0x1", "0x2", "0x3"] }));
  });

  it("uses explicit bounds without estimation and submits the normal V3 fields", async () => {
    const { rpc, estimation } = fixture();
    const bounds = {
      l1Gas: { maxAmount: 100n, maxPricePerUnit: 10n },
      l2Gas: { maxAmount: 2n, maxPricePerUnit: 3n },
      l1DataGas: { maxAmount: 20n, maxPricePerUnit: 7n },
    };
    const prepared = await prepareSessionInvoke(rpc, { ...args, bounds });
    expect(estimation).not.toHaveBeenCalled();
    expect(prepared.fee).toEqual({ max: 1146n });
    const submit = vi.spyOn(rpc, "addInvokeTransaction").mockResolvedValue(prepared.hash);
    expect(await submitSessionInvoke(rpc, prepared, key)).toBe(prepared.hash);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      type: "INVOKE", version: "0x3", sender_address: toHex(args.sender), nonce: "0x7",
      account_deployment_data: [], tip: "0x0", paymaster_data: [],
      nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1",
    }));
  });

  it("refuses the retired class for ordinary calls, even on a previously prepared invoke", async () => {
    const { rpc, estimation } = fixture();
    const prepared = await prepareSessionInvoke(rpc, args);
    estimation.mockClear();
    vi.mocked(rpc.classHashAt).mockResolvedValue(0x06293278dc3f66a666340d3c3ad633003b362c427d1ff2f6221f74d7f61d40b6n);
    const submit = vi.spyOn(rpc, "addInvokeTransaction");
    await expect(prepareSessionInvoke(rpc, args)).rejects.toThrow("Unsupported agent class");
    await expect(submitSessionInvoke(rpc, prepared, key)).rejects.toThrow("Unsupported agent class");
    expect(estimation).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("rejects a wrong key or forbidden call before requesting an estimate", async () => {
    const { rpc, estimation } = fixture();
    await expect(prepareSessionInvoke(rpc, { ...args, signer: SessionKey.fromPrivateKey("0x54321").signer })).rejects.toThrow("doesn't match");
    await expect(prepareSessionInvoke(rpc, { ...args, calls: [{ to: 1n, selector: 2n, calldata: [] }] })).rejects.toThrow("doesn't allow");
    expect(estimation).not.toHaveBeenCalled();
  });
});

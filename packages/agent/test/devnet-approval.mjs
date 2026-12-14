// Integration check against a disposable Starknet devnet on loopback only.
// Build the SDK and run scarb --release build in the sibling outis-contracts checkout first.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Account, RpcProvider, Signer, ec, num, stark } from "starknet";
import { loadTypedDataFromFile } from "@outis-wallet/typed-data/node";
import {
  AGENT_ACCOUNT_CLASS_HASH, ORIGINAL_AGENT_CLASS_HASH, SessionKey, boundedApprovalCall,
  agentAccountAddress, prepareAgentDeploy, submitAgentDeploy, randomNonce, sessionSignature,
  sessionMessageHash, sessionProofs, executeFromOutsideCall, outsideExecutionHash,
  findRegisteredSessions, prepareSessionInvoke, registerSessionCall, sessionHash, submitSessionInvoke,
} from "../dist/index.js";
import { Rpc, RpcError, TransactionRevertedError, STRK, selector, toHex, transferCall } from "../dist/core/index.js";

await loadTypedDataFromFile();
const port = Number(process.env.DEVNET_PORT ?? 15739);
const nodeUrl = `http://127.0.0.1:${port}/rpc`;
const rpc = new Rpc(nodeUrl);
const chainId = await rpc.chainId();
const provider = await RpcProvider.create({ nodeUrl });
const [local] = await rpc.request("devnet_getPredeployedAccounts", {});
const deployer = new Account({ provider, address: local.address, signer: local.private_key });

const artifacts = new URL("../artifacts/", import.meta.url);
const baseline = readdirSync(artifacts).find((name) => name.startsWith("outis-account-0.6.0-") && BigInt(name.slice("outis-account-0.6.0-".length)) === ORIGINAL_AGENT_CLASS_HASH);
const release = new URL("../../../../outis-contracts/target/release/", import.meta.url);
async function declare(root, name) {
  const read = (ext) => JSON.parse(readFileSync(new URL(`${name}.${ext}.json`, root), "utf8"));
  const { class_hash, transaction_hash } = await deployer.declareIfNot({
    contract: read("contract_class"), casm: read("compiled_contract_class"),
  });
  if (transaction_hash) await provider.waitForTransaction(transaction_hash);
  return class_hash;
}
const oldClass = await declare(new URL(baseline + "/", artifacts), "OutisAccount");
const newClass = await declare(release, "outis_OutisAccount");
assert.equal(BigInt(oldClass), ORIGINAL_AGENT_CLASS_HASH);
assert.equal(BigInt(newClass), AGENT_ACCOUNT_CLASS_HASH);
const dappClass = await declare(release, "outis_MockDapp");
const deployment = await deployer.deployContract({ classHash: dappClass });
await provider.waitForTransaction(deployment.transaction_hash);
const spender = deployment.contract_address;
class Owner extends Signer {
  async signRaw(msgHash) {
    const { r, s } = ec.starkCurve.sign(msgHash, this.pk);
    return ["0x1", "0x0", ec.starkCurve.getStarkKey(this.pk), num.toHex(r), num.toHex(s)];
  }
}
const owner = stark.randomAddress();
const signer = { pubkey: BigInt(ec.starkCurve.getStarkKey(owner)) };
async function deploy(classHash) {
  const accountAddress = agentAccountAddress(signer, undefined, classHash);
  await rpc.request("devnet_mint", { address: toHex(accountAddress), amount: 100_000_000_000_000_000_000, unit: "FRI" });
  const prepared = await prepareAgentDeploy(rpc, { owner: signer, chainId, classHash });
  assert.equal(prepared.address, accountAddress);
  const { r, s } = ec.starkCurve.sign(toHex(prepared.hash), owner);
  await rpc.waitForTransaction(await submitAgentDeploy(rpc, prepared, { signer, r, s }));
  assert.equal(await rpc.classHashAt(accountAddress), classHash);
  assert.deepEqual(await rpc.call(accountAddress, selector("get_version")), [0n, 6n, 0n]);
  return accountAddress;
}
const original = await deploy(ORIGINAL_AGENT_CLASS_HASH);
const sender = await deploy(AGENT_ACCOUNT_CLASS_HASH);
assert.notEqual(sender, original);
const address = toHex(sender);
const account = new Account({ provider, address, signer: new Owner(owner), cairoVersion: "1" });
const first = new Account({ provider, address: toHex(original), signer: new Owner(owner), cairoVersion: "1" });
await assert.rejects(first.execute([{ contractAddress: first.address, entrypoint: "upgrade", calldata: [newClass, "0x0"] }]),
  (error) => String(error.message).includes("outis/downgrade-not-allowed"));
assert.equal(await rpc.classHashAt(original), ORIGINAL_AGENT_CLASS_HASH);
console.log("PASS both 0.6.0 deployment classes derive distinct addresses and reject a same-version upgrade");
const key = SessionKey.generate();
const recipient = BigInt(stark.randomAddress());
const call = (entry, args = []) => rpc.call(sender, selector(entry), args);
async function self(entrypoint, calldata) {
  const tx = await account.execute([{ contractAddress: address, entrypoint, calldata: calldata.map(toHex) }]);
  await provider.waitForTransaction(tx.transaction_hash);
}
async function register(action, metadata, token = STRK.address, budget = 10n) {
  const session = {
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86400), metadata, sessionKey: key.guid, pool: 0n,
    allowedMethods: [{ contract: action.to, selector: action.selector }], allowedMessages: [],
    spendingLimits: [{ token, amount: budget, period: 0n }],
    feeLimit: { amount: 5n * 10n ** 18n, period: 0n },
  };
  await self("register_session", registerSessionCall(sender, session).calldata);
  const id = sessionHash(session, chainId, sender);
  assert.deepEqual(await call("is_session_registered", [id]), [1n]);
  return {
    spent: async () => (await call("get_session_spending", [id, token]))[1],
    prepare: () => prepareSessionInvoke(rpc, { chainId, sender, signer: key.signer, session, calls: [action] }),
    fees: () => call("get_session_fees", [id]),
    async relay() {
      const execution = { caller: BigInt(local.address), nonce: randomNonce(), executeAfter: 0n, executeBefore: session.expiresAt, calls: [action] };
      const signed = key.sign(sessionMessageHash(outsideExecutionHash(execution, chainId, sender), id));
      const signature = sessionSignature({ session, sessionSignature: signed, proofs: sessionProofs(session, execution.calls) });
      const { calldata } = executeFromOutsideCall(sender, execution, signature);
      const tx = await deployer.execute([{ contractAddress: address, entrypoint: "execute_from_outside_v2", calldata: calldata.map(toHex) }]);
      await provider.waitForTransaction(tx.transaction_hash);
    },
    async invoke() {
      const tx = await this.prepare();
      const txHash = await submitSessionInvoke(rpc, tx, key);
      await rpc.waitForTransaction(txHash);
    },
  };
}
const prior = await register(transferCall(STRK, recipient, 2n), "existing");
await prior.invoke();
assert.equal(await prior.spent(), 2n);
const scoped = await register(boundedApprovalCall({
  token: toHex(STRK.address), amount: "10", spender, entrypoint: "buy",
  calldata: [toHex(STRK.address), toHex(recipient), "0x3", "0x0"],
}), "scoped", STRK.address, 20n);
const found = await findRegisteredSessions(rpc, { sessionKeyGuid: key.guid, metadata: "scoped", chainId });
assert.equal(found.length, 1);
assert.equal(found[0].account, sender);
assert.equal(found[0].session.allowedMethods[0].contract, 0n);
const allowance = () => rpc.call(STRK.address, selector("allowance"), [sender, BigInt(spender)]);
await scoped.invoke();
assert.deepEqual(await allowance(), [0n, 0n]);
assert.deepEqual(await rpc.call(STRK.address, selector("balance_of"), [recipient]), [5n, 0n]);
assert.equal(await scoped.spent(), 10n);
const fees = await scoped.fees();
await scoped.relay();
assert.deepEqual(await scoped.fees(), fees);
assert.deepEqual(await allowance(), [0n, 0n]);
assert.deepEqual(await rpc.call(STRK.address, selector("balance_of"), [recipient]), [8n, 0n]);
assert.equal(await scoped.spent(), 20n);
await assert.rejects(() => scoped.invoke(), (error) =>
  error instanceof RpcError && error.method === "starknet_estimateFee" && JSON.stringify(error.data).includes("session/spending-limit"),
);
assert.deepEqual(await allowance(), [0n, 0n]);
assert.equal(await scoped.spent(), 20n);
console.log("PASS normal and relayed partial fills share a lifetime budget, clear the grant and refuse a third call");

// Estimate while cleanup works, then actually submit a transaction with ineffective cleanup.
// The execution must roll back the spender's transfer as well as the temporary allowance.
const mockClass = await declare(release, "outis_MockErc20");
const mockDeployment = await deployer.deployContract({ classHash: mockClass });
await provider.waitForTransaction(mockDeployment.transaction_hash);
const token = BigInt(mockDeployment.contract_address);
async function configure(entrypoint, calldata) {
  const tx = await deployer.execute([{ contractAddress: toHex(token), entrypoint, calldata: calldata.map(toHex) }]);
  await provider.waitForTransaction(tx.transaction_hash);
}
await configure("mint", [sender, 10n, 0n]);
const failure = await register(boundedApprovalCall({
  token: toHex(token), amount: "10", spender, entrypoint: "buy",
  calldata: [toHex(token), toHex(recipient), "0x3", "0x0"],
}), "rollback", token);
const prepared = await failure.prepare();
await configure("set_approval_fault", [3n]);
const failedTx = await submitSessionInvoke(rpc, prepared, key);
await assert.rejects(rpc.waitForTransaction(failedTx), (error) =>
  error instanceof TransactionRevertedError && error.message.includes("session/residual-allowance"),
);
assert.deepEqual(await rpc.call(token, selector("balance_of"), [sender]), [10n, 0n]);
assert.deepEqual(await rpc.call(token, selector("balance_of"), [recipient]), [0n, 0n]);
assert.deepEqual(await rpc.call(token, selector("allowance"), [sender, BigInt(spender)]), [0n, 0n]);
assert.equal(await failure.spent(), 0n);
console.log("PASS failed cleanup reverted transfer, allowance and spending counter");

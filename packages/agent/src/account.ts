import { selector, serializeSigner, type Call, type Signer } from "./core/index.ts";
import { hash, shortString } from "starknet";

// The bounded-approval build of OutisAccount 0.6.0. The class hash identifies the
// deployment even when a previous build has the same version number.
export const BOUNDED_APPROVAL_CLASS_HASH = 0x42334a7b6cd3141a6d228ed4530f05fab1cea29d05f6c3923b3157d35230c9fn;
export const AGENT_ACCOUNT_CLASS_HASH = 0x17a26dc057932d2ee810360b4c4e89ccbefac1365adfcf6b9309bfa752b31d4n;
export const AGENT_CLASSES = [AGENT_ACCOUNT_CLASS_HASH, BOUNDED_APPROVAL_CLASS_HASH] as const;
/** Historical deployment classes are valid for recovery and owner operations. */
export function supportedAgentClass(value: bigint | undefined): boolean {
  return AGENT_CLASSES.some(hash => hash === value);
}

/** Minimum version for new approvals, enforced by the exact supported class hash. */
export function supportsNewSessions(value: bigint | undefined): boolean {
  return value === AGENT_ACCOUNT_CLASS_HASH;
}

/** Fixed owner self-call. No migration calls or class hash can come from an approval link. */
export function agentUpgradeCall(address: bigint, currentClass: bigint | undefined): Call {
  if (currentClass !== BOUNDED_APPROVAL_CLASS_HASH) throw new Error("Unsupported agent upgrade");
  return { to: address, selector: selector("upgrade"), calldata: [AGENT_ACCOUNT_CLASS_HASH, 0n] };
}

/**
 * The salt every agent account is deployed with: its own, where a user's main account takes 0, so that
 * an agent's account and a main account on the same class never share an address, and an address can be
 * told an agent's by computing it again (user, 2026-11-10: agents' deployment data "specific").
 */
export const AGENT_ACCOUNT_SALT = BigInt(shortString.encodeShortString("outis/agent"));

/** `constructor(owner: Signer, guardian: Option<Signer>)`: an agent has no guardian (`Option::None`, serialized as 1). */
export function agentConstructorCalldata(owner: Signer): bigint[] {
  return [...serializeSigner(owner), 1n];
}

/**
 * Address of the agent account owned by `owner`. The same whether it is deployed by a deploy-account
 * transaction or through the UDC with `unique` false: both deploy from address zero.
 */
export function agentAccountAddress(owner: Signer, salt: bigint = AGENT_ACCOUNT_SALT, classHash: bigint = AGENT_ACCOUNT_CLASS_HASH): bigint {
  if (!supportedAgentClass(classHash)) throw new Error("Unsupported agent class");
  const DEPLOYER = 0n;
  return BigInt(hash.calculateContractAddressFromHash(salt, classHash, agentConstructorCalldata(owner), DEPLOYER));
}

/** Match the exact stored address. A new default class must never redirect an existing agent. */
export function agentDeploymentClass(owner: Signer, address: bigint): bigint | undefined {
  return AGENT_CLASSES.find((hash) => agentAccountAddress(owner, AGENT_ACCOUNT_SALT, hash) === address);
}

import { serializeSigner, type Signer } from "./core/index.ts";
import { hash, shortString } from "starknet";

/**
 * The original agent account class: OutisAccount 0.6.0 (outis-wallet/contracts, branch slh-dsa on 8032c86), the
 * class meant for users' own accounts too, run first by agents as its testbed. An agent's account has an
 * owner and no guardian. Unaudited, so an agent account only ever holds a small balance. Built with
 * Cairo 2.22 (Sierra 1.10). Declared on Sepolia on 2026-12-07 (transaction 0x05f063e5…a446539, block
 * 19285331) and on mainnet on 2026-12-08 (transaction 0x0667b2bd…cb209, block 19157649). The artifact
 * is in `artifacts/outis-account-0.6.0-<hash>/`.
 *
 * Every agent account address contains this hash, so it is permanent for the accounts created with it.
 *
 * A session's message signature signs 'message' first in this class (`sessionSignedMessageHash`), and the
 * class refuses one for the STRK20 pool's `CallSet` message. It also accepts SLH-DSA-BLAKE2s-128s keys,
 * which this package doesn't sign with yet. The classes agents ran before (0x06fe9051…05e24, declared
 * 2026-11-20, and 0x072cbe98…daf42, declared 2026-11-10) check other signatures, and this package no
 * longer signs for them. Those accounts are still their owners', who can move what they hold.
 */
export const ORIGINAL_AGENT_CLASS_HASH = 0x06293278dc3f66a666340d3c3ad633003b362c427d1ff2f6221f74d7f61d40b6n;

// Both classes report 0.6.0. The release build with bounded approvals has its own address space.
export const BOUNDED_APPROVAL_CLASS_HASH = 0x42334a7b6cd3141a6d228ed4530f05fab1cea29d05f6c3923b3157d35230c9fn;
export const AGENT_ACCOUNT_CLASS_HASH = BOUNDED_APPROVAL_CLASS_HASH;
export const AGENT_DEPLOYMENT_CLASSES = [AGENT_ACCOUNT_CLASS_HASH, ORIGINAL_AGENT_CLASS_HASH] as const;
export function supportedAgentClass(value: bigint | undefined): boolean {
  return AGENT_DEPLOYMENT_CLASSES.some((hash) => hash === value);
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
  return AGENT_DEPLOYMENT_CLASSES.find((hash) => agentAccountAddress(owner, AGENT_ACCOUNT_SALT, hash) === address);
}

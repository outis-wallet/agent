import { serializeSigner, type Signer } from "./core/index.ts";
import { hash, shortString } from "starknet";

/**
 * The agent account class: OutisAccount 0.6.0 (outis-wallet/contracts at a35f0f4), the class meant for
 * users' own accounts too, run first by agents as its testbed. An agent's account has an owner and no
 * guardian. Unaudited, so an agent account only ever holds a small balance. Declared on Sepolia on
 * 2026-11-20 (transaction 0x04b5f282…6f4dc75, block 18409177). The artifact is in
 * `artifacts/outis-account-0.6.0-<hash>/`.
 *
 * Every agent account address contains this hash, so it is permanent for the accounts created with it.
 *
 * Since this class a session signature is `['session', kind, ...]` and a session names a pool. The
 * class agents ran before (0x072cbe98…daf42, declared 2026-11-10) reads another layout, and this
 * package no longer signs for it. Those accounts are still their owners', who can move what they hold.
 */
export const AGENT_ACCOUNT_CLASS_HASH = 0x06fe9051635c9f235bef008f6fcd6b14d2efd5c78cf163af39b4e2e4a4505e24n;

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
export function agentAccountAddress(owner: Signer, salt: bigint = AGENT_ACCOUNT_SALT): bigint {
  const DEPLOYER = 0n;
  return BigInt(hash.calculateContractAddressFromHash(salt, AGENT_ACCOUNT_CLASS_HASH, agentConstructorCalldata(owner), DEPLOYER));
}

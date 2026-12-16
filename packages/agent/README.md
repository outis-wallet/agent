# @outis-wallet/agent

The Outis SDK for Starknet agent accounts. It builds approval links, discovers
sessions and signs direct and relayed calls. Use Node.js 22 or later.

## Compatibility

Version 0.5.0 requires a wallet that accepts v3 (Restricted) and v4 (Open)
requests. Check that the following OutisAccount 0.6.1 class is declared on the
target network before deploying or upgrading an agent.

`0x17a26dc057932d2ee810360b4c4e89ccbefac1365adfcf6b9309bfa752b31d4`

Use 0.4.3 for existing 0.6.0 sessions. Only the owner can upgrade the account.
Upgrading keeps the account address and balances, ends all prior sessions and
leaves existing allowances in place. Request a fresh session after the upgrade.

## Session limits

Restricted sessions list the allowed methods. Open sessions allow the agent to
choose apps and methods at execution time. Each session has one lifetime Approval
& Send Limit per token. A grant of 60 counts as 60 even if the app only uses 20.
A direct send of 40 then exhausts a limit of 100. Fees have their own budget.

Other app actions, owner-created allowances and separately scoped signatures
such as permits can affect funds outside these limits. Agent accounts are
experimental and unaudited.

See the [project documentation](https://github.com/outis-wallet/agent) and the
[matching CLI](https://www.npmjs.com/package/@outis-wallet/agent-cli/v/0.5.0).

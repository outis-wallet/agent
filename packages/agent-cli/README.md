# @outis-wallet/agent-cli

The Outis CLI for AI agents: a bot (Claude Code, OpenClaw, Hermes, Codex, anything that runs commands)
gets a Starknet account of its own, funded from the user's Outis wallet, and spends from it within
limits the user sets and the account enforces on-chain.

**Before installing 0.5.0**, check that the wallet accepts v3 and v4 links and the
OutisAccount 0.6.1 class is declared on your network. Keep using CLI 0.4.3 for existing
0.6.0 sessions until the owner upgrades the account. The upgrade ends those sessions.

**The bot never holds a private key to an account.** The owner key stays in the user's Outis wallet.
The bot holds only a session key, made on its own machine. The agent account's contract checks every
transaction signed with that key, on-chain, and runs it only if it fits the session the user approved:

- it calls only the contract entrypoints the user allowed;
- it counts every successful bounded grant and direct send against one lifetime Approval & Send Limit per token per session,
- it checks network fees separately, along with expiry and revocation.

Other permitted app calls, separately approved domain and type signatures (including permits),
and allowances the owner creates now or later can affect funds outside this quota.
Zero or missing limits block direct sends and grants. They do not make other calls read-only.

The user adds the bot in the Outis wallet first (Accounts → Add account → AI agent). The wallet
gives the bot a message with its account's address, and the bot connects without asking for anything:

```bash
npm install -g @outis-wallet/agent-cli@0.5.0
outis connect --name "Trader" --json                        # the link and code for the user
outis connect --wait --account 0x… --json                   # finishes once the account is deployed
outis balance --json                                        # it can read, but not act, until it asks
```

`connect` prints a link and a 16-digit code. The user opens the link in the Outis wallet (the Chrome
extension), checks the code, funds the account and approves. When a task needs more, the bot asks for
a session and proposes its limits. The user sees them, changes any they want, and approves:

```bash
outis connect --name "Trader" --ask send,swap --limit 10:STRK --for 1d --json   # limits it proposes
outis connect --wait --json   # picks the session up once it is registered
outis budget --json           # what is left to spend
outis send 1 STRK 0x… --json  # a transfer within the budget
```

`outis --help` lists every command. [SKILL.md](SKILL.md) teaches an agent to use it.

## Open access

Restricted sessions are the default. To let the agent choose apps, methods and bounded
spenders at execution time, request Open access explicitly.

```sh
outis connect --open --limit 100:USDC --limit 50:STRK --fees 5 --days 7
```

Open uses a v4 link. The owner must tick Open access separately. Restricted requests use v3.
Do not combine `--open` with `--ask`, `--method` or a connection-time `--approval`.
Signatures still require separate `--message` permissions for the exact domain and type.
Check `outis status --json` for `access` and pin a session with `--session HASH`.

Open includes direct sends and lets the agent choose the token, spender, method, arguments
and amount for each standalone `execute --approval` or `outside --approval`. Each signed
operation commits to all of them. The account requires zero initial allowance and clears it
afterward. The full grant and every direct send count toward the same lifetime limit per token.
A zero or omitted limit allows neither. Fees are separate. Raw approvals and account
administration remain unavailable.

**Open access can affect assets beyond these limits**, even with zero token limits.
Any app action may affect NFTs, positions or funds through existing or future owner allowances
and other app-specific operations. Permitted signatures can also authorize spending independently.
Use a dedicated account with only the assets and permissions intended for this agent.

## Outside execution

`outis outside` signs calls for a separate fee-paying relayer. It uses the account's
SNIP-9 v2 `execute_from_outside_v2` entrypoint and a random, independent nonce, so
different games or jobs can have outstanding calls at once. It does not submit a
transaction or hold a relayer key. The relayer address is bound into the signature.

```sh
outis outside --network mainnet --calls moves.json --caller 0xRELAYER --nonce 0x1234 --valid-for 300 --json
```

`moves.json` has the same array format as `outis execute --calls`. The JSON result's
`relayCall` is `{contract, entrypoint, calldata}`; give it to the named relayer to
submit. Several results can be submitted in separate transactions or placed in one
relayer multicall. The session still limits the methods and token spending. The
relayer pays network fees, so the session's fee budget does not cap those fees.
For a second Outis agent account acting as relayer, the owner must approve its
`execute_from_outside_v2` method on the first account and a fee budget. Put up to
16 `relayCall` objects in a JSON array and run `outis execute --calls relay.json`
under that relayer's CLI home. One relayer transaction can then carry a wave of
independent calls, subject to network size and gas limits.

Omitting `--nonce` generates a random one. For a job that may be retried after a
lost answer, keep a stable nonce for that one action and check its on-chain result
before signing it again. Signing the same spending action with a *different* nonce
can let it execute twice. `--valid-for` is in seconds and defaults to 300.

Sepolia and mainnet, once the user has turned AI agents on in their wallet (Settings → Experimental).
Agent accounts are new and unaudited: keep what you put in them small.

Requires Node.js 22 or later.

## Networks

`--network sepolia` (the default for a bot with no account yet) or `--network mainnet`, since 0.3.2. The
wallet's message to the bot names the network in its commands. A command without the flag uses the one
network the bot has an account on. `OUTIS_NETWORK` sets it too, and `OUTIS_RPC_URL` gives another node
of the same network.

Outis's own nodes answer the wallet only, which they tell by the origin a request names. The CLI names
that origin (`https://key.outis.xyz`) to Outis's node, since 0.3.2. A node you name in `OUTIS_RPC_URL`
is never sent it.

## Bounded approvals

CLI 0.5.0 generates v3 and v4 links for Outis 0.6.1 and keeps existing state under
`v5/<network>`. The matching wallet must use the same SDK. Only v3 and v4 links can be approved.
For a deployed bounded-approval 0.6.0 account, the owner selects Upgrade account in
Outis and reviews the fee. Upgrading keeps the address and assets and ends all existing
sessions. Generate a fresh request with `outis connect` and approve it separately.
An old pending request cannot be resumed with `--wait`.

Use `--approval TOKEN:SPENDER:ENTRYPOINT:AMOUNT[:ARG,...]` with the same value on
`connect` and `execute`. Write the amount in whole-token units. Arguments use the normal
calldata syntax, including `u256:N`. Verify the spender address, action ABI and recipient
before requesting the session. For a ticket payment with the player in the second argument,
the flow on the new agent is

```sh
action="DTICKET:${SPENDER}:new_game:1:0,${PLAYER},0"
outis connect --network mainnet --approval "$action" --limit 1:DTICKET --for 1d --json
# After the owner has reviewed the link and approved it
outis connect --network mainnet --wait --json
outis execute --network mainnet --approval "$action" --json
```

Both --limit and --approval accept any ERC-20
by contract address; mainnet DTICKET also has a symbol alias. The wallet reads unfamiliar token
metadata from the chain and shows its full address for review. The proposal
must include the lifetime token limit. The owner can edit that limit. The account requires
an initial zero allowance, sets the exact grant, invokes only the committed spender call
and clears any remainder. Each success consumes exactly the full grant. A grant of one
and a budget of one therefore allow one success. Raw approvals, NFT operators and mixed
batches remain unavailable. A changed argument requires a new commitment.

A partial fill may spend less than the grant. The full grant must fit the remaining budget.
A 60 grant that uses 20 followed by a 40 transfer exhausts a limit of 100.
Direct sends require explicit permission (`--ask send` or the token's `transfer` method).
Use the standard ERC-20 transfer ABI with a recipient and a u256. The token must return true.
Incoming funds never refill a limit. Reverted executions roll back token charges.
Signing for a relayer reserves nothing until execution. A conflicting owner allowance for the
same token and spender blocks the grant and remains intact.

Use `--session HASH` with `send`, `execute`, `outside`, `sign`, `private` or `budget` to
pin the session. Failure never selects another session when pinned. `budget --json` reports
`grantedAndSent` for current sessions. Legacy entries in `status --json` have
`requiresReapproval: true` and cannot be selected for an action.

The CLI tries active sessions newest first, preferring the last registration within a block.
A single session must cover all calls and the known
spending and fee requirements. A private operation remains tied to its proof. The CLI never
retries submission using another session. `status --json` lists method commitments, and
`budget --session HASH --json` looks up a specific session. Transaction and signing results
include the selected session hash in JSON. Without a hash, `budget` checks the newest active
session. Both modes verify live registration and revocation. By default `balance` includes STRK,
reviewed approval tokens such as mainnet DTICKET, and tokens from all active sessions.

# @outis-wallet/agent-cli

The Outis CLI for AI agents: a bot (Claude Code, OpenClaw, Hermes, Codex, anything that runs commands)
gets a Starknet account of its own, funded from the user's Outis wallet, and spends from it within
limits the user sets and the account enforces on-chain.

**The bot never holds a private key to an account.** The owner key stays in the user's Outis wallet.
The bot holds only a session key, made on its own machine. The agent account's contract checks every
transaction signed with that key, on-chain, and runs it only if it fits the session the user approved:

- it calls only the contract entrypoints the user allowed;
- it spends no more than each token's limit per period, plus its own fee limit;
- the session hasn't expired or been revoked.

A leaked session key can spend no more than its session allows, and it can never reach the user's own
accounts. [How it works](https://github.com/outis-wallet/agent#the-agent-never-holds-a-private-key-to-an-account).

The user adds the bot in the Outis wallet first (Accounts → Add account → AI agent). The wallet
gives the bot a message with its account's address, and the bot connects without asking for anything:

```bash
npm i -g @outis-wallet/agent-cli@0.4.3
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

CLI 0.4.3 requires the bounded-approval class of Outis 0.6.0 on mainnet or Sepolia,
including for ordinary sessions. Create a new AI agent and connect to the address it shows.
The CLI stores this class's state under `v5/<network>` inside the agent home. It leaves older
files untouched. Use the previous release to manage any older account. Changing versions
does not revoke existing sessions or move balances.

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

The wallet offers STRK, ETH and USDC for ordinary budgets. A scoped call may name any ERC-20
by contract address; mainnet DTICKET also has a symbol alias. The wallet reads unfamiliar token
metadata from the chain and shows its full address for review. The proposal
must include the lifetime token limit. The owner can edit that limit. The account requires
an initial zero allowance, sets the exact grant, invokes only the committed spender call
and clears any remainder. Each success consumes at least the full grant. A grant of one
and a budget of one therefore allow one success. Raw approvals, NFT operators and mixed
batches remain unavailable. A changed argument requires a new commitment.

A partial fill may spend less than the grant. The full grant must fit the remaining budget.
The CLI simulates the debit and checks fee funding separately. The wallet excludes every token
requested for a bounded call from Send and Swap in that request, even if the owner unticks it.

The CLI tries active sessions newest first, preferring the last registration within a block.
A single session must cover all calls and the known
spending and fee requirements. A private operation remains tied to its proof. The CLI never
retries submission using another session. `status --json` lists method commitments, and
`budget --session HASH --json` looks up a specific session. Transaction and signing results
include the selected session hash in JSON. Without a hash, `budget` checks the newest active
session. Both modes verify live registration and revocation. By default `balance` includes STRK,
reviewed approval tokens such as mainnet DTICKET, and tokens from all active sessions.

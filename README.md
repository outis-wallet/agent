# Outis agent

AI agents with a Starknet account of their own. A bot that runs commands (Claude Code, OpenClaw,
Hermes, Codex) gets an account the user funds from their [Outis](https://outis.xyz) wallet. It spends
from that account through a session the user approves, within limits the account enforces on-chain.
The bot never holds a key that can do more than its session allows, and never reaches the user's own
accounts.

| Directory | Package | What it is |
| --- | --- | --- |
| [`packages/agent-cli`](packages/agent-cli) | [`@outis-wallet/agent-cli`](https://www.npmjs.com/package/@outis-wallet/agent-cli) | The `outis` command the bot runs, and [SKILL.md](packages/agent-cli/SKILL.md), which teaches it how |
| [`packages/agent`](packages/agent) | `@outis-wallet/agent` | The library: the agent account's address, sessions and their hashes, the link that asks for one, the transactions a session signs |
| [`packages/typed-data`](packages/typed-data) | `@outis-wallet/typed-data` | SNIP-12 hashing by the crate below, in WebAssembly |
| [`crates/typed-data`](crates/typed-data) | `outis-typed-data` (Rust) | SNIP-12 typed data hashed exactly as starknet.js hashes it, refusing what it would read two ways |

Version 0.5.0 requires an Outis wallet with v3 and v4 request support and the OutisAccount
0.6.1 class declared on the target network. Before upgrading, check that both are available.
Keep using 0.4.3 for an existing 0.6.0 session until the owner is ready to upgrade.
Enable AI agents in the wallet under Settings → Experimental.
Agent accounts are new and unaudited: keep what you put in them small.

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

## The agent never holds a private key to an account

An agent account has two kinds of key, and the agent only ever has the weaker one.

- **The owner key stays in the user's wallet.** The wallet derives it from the wallet's seed, the one
  the recovery phrase restores, and never gives it to the agent or the CLI. Only the owner key can register or revoke a
  session, change the account, or move funds without limits.
- **The agent holds a session key.** The CLI makes it on the agent's machine. It can do nothing until
  the user approves a session for it, and then only what that session allows.

The account contract itself does the checking, on-chain: every transaction signed with a session key is
checked before it runs, and every message signed with one is checked when its signature is verified.
The wallet's screens and the CLI's checks aren't what stop it. A session allows only:

- **Named contract entrypoints.** It can call only the contract methods the user approved, such as
  `transfer` on STRK. Any other call is refused.
- **Approval & Send Limit.** Each token has one lifetime quota per session for direct sends
  and bounded grants. Fees have their own limit.
- **Named kinds of message.** It can sign only SNIP-12 messages of the types the user approved.
- **Until it ends.** A session has an expiry, and the user can revoke it at any time. Changing the
  account's owner ends every session too.

Each successful [bounded approval](packages/agent-cli/README.md#bounded-approvals) charges
the full amount once, including the unused part. A grant of 60 followed by a direct send of
40 exhausts 100, even when the spender only takes 20. Incoming funds never replenish the
quota. Omitted and zero quotas block both operations. A positive quota alone grants no method.
Other approved app actions, current and future owner allowances, and permitted signatures
such as permits can move funds independently. Review those permissions separately.

## How an agent gets a session

1. The bot runs `outis connect`. The CLI makes a session key, kept on the bot's machine, and prints a
   link (`https://outis.xyz/agent#agent=…`) with what the bot asks for: which actions (send, swap,
   sign), which contract methods, which kinds of message. It also prints a 16-digit code made from the
   key.
2. The user opens the link in the Outis wallet (the Chrome extension) and checks that the code is the
   one the bot shows. The wallet doesn't trust anything in the link: it hashes everything it shows
   again. The user chooses the limits (how much it may grant or send per token, what it
   may pay in fees, when it ends) and approves.
3. The wallet registers the session on the agent's own account, an Outis account whose owner key the
   wallet derives from the user's recovery phrase. Nothing on-chain links that account to the user's
   others.
4. The CLI finds the registration on-chain by its key (`outis connect --wait`, or `outis sync`). From
   then on the bot signs its own transactions with the session key, and the account checks each
   against the session's limits before it runs.

Since CLI 0.3.0 the user sets the agent up in the wallet before it asks for anything. They add it in
the wallet, which shows the agent's account address and a message for the bot. The bot runs `outis
connect` with nothing to ask for, and the user approves that link the same way. The wallet takes a
bot's link only for an agent added this way. The wallet funds and
deploys the account but registers no session, so the key can't do anything yet. `outis connect --wait
--account <address>` finishes once the account is deployed, and the bot can read what it holds. When
a task needs more, the bot asks for a session as above.

The user can stop an agent at any time, which revokes its sessions, and sweep what its account holds
back to their own.

## One reading of what is signed

A session is SNIP-12 typed data. The wallet shows the user what a session allows, the agent signs
with it, and the account verifies it. All three must read the same bytes the same way, or the user
approves one thing and the account allows another. So every SNIP-12 hash here comes from one place,
the `outis-typed-data` crate. The Outis wallet hashes with the same crate, and its tests check it
against starknet.js's hashes ([`crates/typed-data/tests/vectors.json`](crates/typed-data/tests/vectors.json)).
`packages/agent/src/core` is a copy of the parts of the wallet's own core that the agent needs,
declaration for declaration.

## Building

Needs Node.js 22, pnpm, Rust with the `wasm32-unknown-unknown` target, and wasm-pack.

```bash
pnpm install
pnpm build:wasm    # crates/typed-data → packages/typed-data/pkg
pnpm test          # the crate's tests, then every package's
pnpm --filter @outis-wallet/agent-cli build
```

## Reporting a security issue

Report it privately through GitHub (Security → Report a vulnerability) rather than in an issue.

## License

[MIT](LICENSE)

## Versions

`@outis-wallet/agent` and `@outis-wallet/agent-cli` share one version and are published together, from
one commit. The CLI holds the library it was built with, so one number names both, and a wallet that
takes the library at a version works with the CLI of that version.

## Account compatibility

SDK 0.5.0 targets the 0.6.1 class `0x17a26dc057932d2ee810360b4c4e89ccbefac1365adfcf6b9309bfa752b31d4`.
Requests v3 and v4 use `policyVersion: 2`, `register_session_v2` and SNIP-12 domain version
`'2'`. Legacy hashes are readable for history. New registrations and signing require
explicit policy 2. A legacy link or pending request requires a fresh v3 or v4 request.

The wallet owner can upgrade a bounded-approval 0.6.0 agent in place. The owner reviews
the target class and maximum fee separately from the fresh session. The upgrade ends
every prior session. The address, balances, existing allowances and historical records
remain. The CLI cannot initiate an upgrade with a session key. Use the current CLI
and wallet together. Older CLIs may refuse the new class.
Each signature kind retains its own scope with the extra `'v2'` marker after `'session'`.
Discovery verifies the policy against the event hash without changing the event schema.

## Local account and approval checks

Build the SDK, including its typed-data dependency, and run `scarb --release build` in a
sibling checkout named `outis-contracts`. Start a disposable starknet-devnet 0.12.0 on
127.0.0.1 port 15739 with seed 0. Run the following from the agent checkout with Node 22.

```sh
node --experimental-strip-types packages/agent/test/devnet-approval.mjs
```

The test uses local predeployed accounts and generated keys. It deploys the revised class,
checks that the previous class is refused for both deployment and a downgrade, registers a scoped call, and checks discovery,
shared spending across direct and relayed execution, and rollback after failed cleanup.
Set `DEVNET_PORT` to change the local port.

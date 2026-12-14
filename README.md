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

Sepolia and mainnet, once the user has turned AI agents on in their wallet (Settings → Experimental).
Agent accounts are new and unaudited: keep what you put in them small.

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
- **Spending up to its limits.** It can spend each token only up to an amount per period (for example
  10 STRK a day), and pay fees only up to its own fee limit.
- **Named kinds of message.** It can sign only SNIP-12 messages of the types the user approved.
- **Until it ends.** A session has an expiry, and the user can revoke it at any time. Changing the
  account's owner ends every session too.

Raw allowances and operator grants remain forbidden. The 0.4.0 release candidate supports one
[transaction-scoped approval](packages/agent-cli/README.md#bounded-approvals) at a time on a new
agent account using the revised 0.6.0 class. It binds the exact action, clears its allowance in the same transaction
and charges the greater of the grant and the token's net debit to a lifetime budget.

The worst a leaked or misbehaving session key can do is spend what its session allows, until it
expires or the user stops it. It can never touch the user's own accounts: an agent account isn't
linked to them, on-chain or anywhere else.

## How an agent gets a session

1. The bot runs `outis connect`. The CLI makes a session key, kept on the bot's machine, and prints a
   link (`https://outis.xyz/agent#agent=…`) with what the bot asks for: which actions (send, swap,
   sign), which contract methods, which kinds of message. It also prints a 16-digit code made from the
   key.
2. The user opens the link in the Outis wallet (the Chrome extension) and checks that the code is the
   one the bot shows. The wallet doesn't trust anything in the link: it hashes everything it shows
   again. The user chooses the limits (what the session may spend per token and per period, what it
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

## Local account and approval checks

The two builds both report 0.6.0. New addresses use `BOUNDED_APPROVAL_CLASS_HASH`
(`0x42334a7b6cd3141a6d228ed4530f05fab1cea29d05f6c3923b3157d35230c9f`).
Original addresses remain usable for ordinary sessions. The SDK can derive and deploy either
address by its class hash. Only the new class supports bounded approvals. Keep the old artifact
in place for existing deployments and for the local comparison.
Build the SDK, including its typed-data dependency, and run `scarb --release build` in a
sibling checkout named `outis-contracts`. Start a disposable starknet-devnet 0.12.0 on
127.0.0.1 port 15739 with seed 0. Run the following from the agent checkout with Node 22.

```sh
node --experimental-strip-types packages/agent/test/devnet-approval.mjs
```

The test uses local predeployed accounts and generated keys. It deploys both 0.6.0
builds, confirms a same-version upgrade is refused, registers a scoped call, and checks discovery,
shared spending across direct and relayed execution, and rollback after failed cleanup.
Set `DEVNET_PORT` to change the local port.

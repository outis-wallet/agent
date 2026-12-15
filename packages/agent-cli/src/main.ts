import { parseArgs } from "node:util";
import { loadTypedDataFromFile } from "@outis-wallet/typed-data/node";
import { call, execute, send, transaction } from "./commands/act.ts";
import { connect, syncCommand } from "./commands/connect.ts";
import { privateCommand } from "./commands/private.ts";
import { balance, budget, status } from "./commands/read.ts";
import { sign } from "./commands/sign.ts";
import { context } from "./context.ts";
import { withNodeOrigin } from "./nodeOrigin.ts";
import { CliError, printer } from "./output.ts";

const HELP = `outis: an Outis agent account, driven by a session the user approved.

Usage: outis <command> [options]

  connect [--name N] [--ask send,swap,sign] [--method <contract>:<entrypoint>[:<why>]]...
          [--approval TOKEN:SPENDER:ENTRYPOINT:AMOUNT[:ARG,...]]...
          [--message <typed-data.json>]... [--limit <amount>:<token>]... [--fees <STRK>]
          [--for 1d|7d|30d] [--wait] [--account <address>]
                         ask the user for a session: prints a link to approve.
                         --ask names actions the keychain knows; --method asks for any other
                         contract method, --message for a kind of message (from an example).
                         --limit proposes what the session may spend of a token in all, --fees
                         its fee budget in all (2 STRK), --for how long it lasts (7 days). The
                         user can change any of them.
                         With none of them, the link only connects you to the account the user
                         set up for you: --wait --account <address> finishes once it is deployed
  sync [--account <address>]
                         look for sessions the user approved. --account names your account, as
                         the user's wallet shows it, where it changed or sessions for the key
                         turn up on more than one
  status                 network, key, account, sessions
  balance [token...]     what the account holds (no session needed)
  budget [--session HASH]  remaining spending and fees for this session (default newest)
  execute --approval TOKEN:SPENDER:ENTRYPOINT:AMOUNT[:ARG,...]
                         run one exact bounded call with its approved arguments and amount
  send <amount> <token> <recipient>
                         send tokens (token: STRK, ETH, USDC... or an address)
  execute <contract> <entrypoint> [calldata...]
                         any call the session allows (calldata: felts, u256:N)
  execute --calls <calls.json | ->
                         several calls in one transaction, in order, all or none: a JSON array of
                         {"contract": "0x…", "entrypoint": "name", "calldata": ["…"]} (1 to 16)
  call <contract> <entrypoint> [calldata...]
                         read a contract
  sign <typed-data.json | -> [--min-life seconds]
                         sign a SNIP-12 message the session allows
  tx <hash> [--wait]     a transaction's status

  The account's private side, where its session names a privacy pool:
  private setup <code>   take the pool code the user's wallet shows for this agent (once)
  private status         what the account holds privately, and what it may still deposit
  private deposit <amount> <token>
                         from the public balance into the private one
  private send <amount> <token> <recipient>
                         to another account's private balance
  private withdraw <amount> <token> [recipient]
                         out of the pool: to the account itself, or to the address named

Options:
  --json                 one JSON object on stdout: {ok, ...} or {ok: false, error: {code, message, next}}
  --network <name>       sepolia, mainnet or devnet; or OUTIS_NETWORK. Left out, the one
                         network you have an account on, or sepolia
  OUTIS_RPC_URL, OUTIS_KEYCHAIN_URL, OUTIS_AGENT_HOME override the defaults.
  OUTIS_SHORTENER_URL= (empty) asks for no short link.
  The prover for private actions comes in the pool code, from the user's wallet, and from nowhere else.
`;

/** Where the built bundle finds the typed-data module, relative to itself: defined by `pnpm build` (esbuild's --define), undefined from the sources. */
declare const OUTIS_TYPED_DATA: string | undefined;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      network: { type: "string" },
      name: { type: "string", default: "" },
      ask: { type: "string", default: "" },
      approval: { type: "string", multiple: true, default: [] },
      session: { type: "string" },
      method: { type: "string", multiple: true, default: [] },
      message: { type: "string", multiple: true, default: [] },
      limit: { type: "string", multiple: true, default: [] },
      fees: { type: "string" },
      for: { type: "string" },
      wait: { type: "boolean", default: false },
      timeout: { type: "string", default: "600" },
      "min-life": { type: "string", default: "86400" },
      account: { type: "string" },
      calls: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const out = printer(values.json);
  const [command, ...args] = positionals;
  if (!command || values.help || command === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  try {
    // The typed-data module (wasm), which the agent library hashes with: the copy beside the built
    // bundle (`pnpm build` defines OUTIS_TYPED_DATA and copies it there), or, run from the sources
    // (tsx), the package's own build.
    await loadTypedDataFromFile(typeof OUTIS_TYPED_DATA === "string" ? new URL(OUTIS_TYPED_DATA, import.meta.url) : undefined);
    const ctx = context(values.network);
    // Outis's node is told the wallet's origin, which it asks for (nodeOrigin.ts).
    globalThis.fetch = withNodeOrigin(globalThis.fetch, ctx.network);
    if (values.approval.length && command !== "connect" && command !== "execute") throw new CliError("usage", "--approval is for connect and execute");
    if (values.session !== undefined && command !== "budget") throw new CliError("usage", "--session is for budget");
    switch (command) {
      case "connect":
        await connect(ctx, out, {
          name: values.name,
          asks: values.ask ? values.ask.split(",").map((a) => a.trim()).filter(Boolean) : [],
          methods: values.method,
          approvals: values.approval,
          messages: values.message,
          limits: values.limit,
          fees: values.fees,
          for: values.for,
          wait: values.wait,
          timeoutSeconds: Number(values.timeout),
          account: values.account,
        });
        break;
      case "sync":
        await syncCommand(ctx, out, values.account);
        break;
      case "status":
        await status(ctx, out);
        break;
      case "balance":
        await balance(ctx, out, args);
        break;
      case "budget":
        await budget(ctx, out, values.session);
        break;
      case "send":
        await send(ctx, out, args);
        break;
      case "execute":
        await execute(ctx, out, args, values.calls, values.approval);
        break;
      case "call":
        await call(ctx, out, args);
        break;
      case "sign":
        await sign(ctx, out, args, Number(values["min-life"]));
        break;
      case "private":
        await privateCommand(ctx, out, args);
        break;
      case "tx":
        await transaction(ctx, out, args, values.wait);
        break;
      default:
        throw new CliError("usage", `Unknown command "${command}"`, "Run `outis help`");
    }
    return 0;
  } catch (error) {
    out.error(error);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));

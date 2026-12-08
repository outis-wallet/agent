import { selector } from "@outis-wallet/agent/core";
import { describe, expect, it } from "vitest";
import { MAX_CALLS, callsFrom, execute } from "../src/commands/act.ts";
import { CliError } from "../src/output.ts";

// Several calls in one transaction (`outis execute --calls`, user 2026-12-08): what a swap needs, a
// transfer to a router, the swap and taking what it bought, landing together or not at all. Here: how
// the file's calls are read and refused. Sending them is act's, as for any other command.

const ROUTER = "0x45f933adf0607292468ad1c1dedaa74d5ad166392590e72676a34d01d7b763";
const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";

describe("the calls in --calls", () => {
  it("are read in order, each to its contract and method, with calldata as for a single execute", () => {
    const calls = callsFrom([
      { contract: STRK, entrypoint: "transfer", calldata: [ROUTER, "u256:2000000000000000000"] },
      { contract: ROUTER, entrypoint: "clear", calldata: [STRK] },
      { contract: ROUTER, entrypoint: "refresh" },
    ]);
    expect(calls).toEqual([
      { to: BigInt(STRK), selector: selector("transfer"), calldata: [BigInt(ROUTER), 2_000_000_000_000_000_000n, 0n] },
      { to: BigInt(ROUTER), selector: selector("clear"), calldata: [BigInt(STRK)] },
      { to: BigInt(ROUTER), selector: selector("refresh"), calldata: [] },
    ]);
  });

  it("are refused, with what is wrong and where, unless every one can be read", () => {
    const good = { contract: ROUTER, entrypoint: "clear", calldata: [STRK] };
    const refused: [string, unknown, RegExp][] = [
      ["not a list", good, /JSON array/],
      ["an empty list", [], /JSON array/],
      ["too many calls", Array.from({ length: MAX_CALLS + 1 }, () => good), /JSON array/],
      ["a contract that isn't an address", [good, { ...good, contract: "router" }], /call 2: "contract"/],
      ["a contract past the 251 bits an address has", [{ ...good, contract: `0x${"f".repeat(64)}` }], /call 1: "contract"/],
      ["a contract at zero", [{ ...good, contract: "0x0" }], /call 1: "contract"/],
      ["a method that isn't a name", [{ ...good, entrypoint: "clear(token)" }], /call 1: "entrypoint"/],
      ["calldata that isn't a list of strings", [{ ...good, calldata: [1] }], /call 1: "calldata"/],
      ["a calldata value that isn't a number", [{ ...good, calldata: ["STRK"] }], /call 1: its calldata/],
      // Each of these read as a number until 2026-12-08: "" and "u256:" as 0, and "-1" as a felt below zero.
      ["an empty calldata value", [{ ...good, calldata: [""] }], /call 1: its calldata/],
      ["a calldata value below zero", [{ ...good, calldata: ["-1"] }], /call 1: its calldata/],
      ["a u256 with no number", [{ ...good, calldata: ["u256:"] }], /call 1: its calldata/],
      ["a calldata value with spaces around it", [{ ...good, calldata: [" 12 "] }], /call 1: its calldata/],
      ["a calldata value past a felt", [{ ...good, calldata: [`0x${"f".repeat(64)}`] }], /call 1: its calldata/],
      ["a u256 past 256 bits", [{ ...good, calldata: [`u256:0x1${"0".repeat(64)}`] }], /call 1: its calldata/],
    ];
    for (const [why, json, message] of refused) {
      let thrown: unknown;
      try {
        callsFrom(json);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, why).toBeInstanceOf(CliError);
      expect((thrown as CliError).code, why).toBe("usage");
      expect((thrown as Error).message, why).toMatch(message);
    }
  });

  it("are read as a single execute's arguments are: one reading for both", async () => {
    // A context that fails if anything is asked of it: a call that can't be read is refused first.
    const ctx = new Proxy({}, { get: () => { throw new Error("nothing should be asked of the node"); } }) as never;
    const out = { json: true, result: () => undefined, error: () => undefined } as never;
    for (const args of [[ROUTER, "clear", ""], [ROUTER, "clear", "-1"], [ROUTER, "clear", "u256:"], ["router", "clear"], [ROUTER, "clear(token)"]]) {
      await expect(execute(ctx, out, args), args.join(" ")).rejects.toMatchObject({ code: "usage" });
    }
  });

  it("can't be given with a call in the arguments too, nor can execute run with neither, and nothing is read or sent", async () => {
    // A context that fails if anything is asked of it: the refusals come first.
    const ctx = new Proxy({}, { get: () => { throw new Error("nothing should be asked of the node"); } }) as never;
    const out = { json: true, result: () => undefined, error: () => undefined } as never;
    await expect(execute(ctx, out, [ROUTER, "clear", STRK], "calls.json")).rejects.toMatchObject({ code: "usage" });
    await expect(execute(ctx, out, [])).rejects.toMatchObject({ code: "usage" });
  });
});

import { executeCalldata, selector, toHex, type Call } from "@outis-wallet/agent/core";
import { MethodNotAllowedError, sessionProofs, type Session } from "@outis-wallet/agent";
import { CallData, cairo, hash, num, transaction } from "starknet";
import { describe, expect, it } from "vitest";
import { callsFrom } from "../src/commands/act.ts";
import { CliError } from "../src/output.ts";

// The calls of `outis execute --calls` have two readers. The CLI reads each value of the file itself
// (act.ts, callsFrom), checks the calls against the session (the library's sessionProofs) and writes
// the transaction's calldata (the library's executeCalldata). The account then reads that calldata as
// any Starknet account does. starknet.js stands in for that second reading here: its own conversion of
// a number written as text, its own u256, and its own writing of a transaction's calls. Where the two
// disagree, the bot's file says one call and the transaction makes another.
//
// Both sides are the real code. The inputs are thousands of generated files, and copies of them with a
// few characters changed. CALLS_DIFF_RUNS sets the rounds (500 by default, to run with the suite), and
// CALLS_DIFF_SEED the seed.

const RUNS = Number(process.env.CALLS_DIFF_RUNS ?? 500);
const FELT_MAX = (1n << 251n) + 17n * (1n << 192n);
const U256_MAX = (1n << 256n) - 1n;

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Entry = { contract: string; entrypoint: string; calldata: string[] };

/** How starknet.js reads one calldata value as the file writes it: a number as text, or `u256:N` as a u256's two felts. */
function byStarknetJs(value: string): bigint[] {
  if (value.startsWith("u256:")) return CallData.compile([cairo.uint256(value.slice(5))]).map((felt) => BigInt(felt));
  // A felt's worth of text that starknet.js takes for a number. Any other text it would encode as a string, which a number isn't.
  if (!num.isStringWholeNumber(value) && !num.isHex(value)) throw new Error("not a number to starknet.js");
  return CallData.compile([value]).map((felt) => BigInt(felt));
}

/** The transaction's calldata as starknet.js writes it for the same file. */
function executeByStarknetJs(entries: Entry[]): bigint[] {
  const calls = entries.map((entry) => ({ contractAddress: entry.contract, entrypoint: entry.entrypoint, calldata: entry.calldata.flatMap((value) => byStarknetJs(value).map(String)) }));
  return transaction.getExecuteCalldata(calls, "1").map((felt) => BigInt(felt));
}

describe("the calls in a --calls file, as the CLI reads them and as starknet.js does", () => {
  it("are the same calls, value for value, and the same transaction calldata", { timeout: Math.max(10_000, RUNS * 40) }, () => {
    const random = seeded(Number(process.env.CALLS_DIFF_SEED ?? 20261208));
    const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const big = (bits: number) => {
      let value = 0n;
      for (let i = 0; i < bits; i += 30) value = (value << 30n) | BigInt(Math.floor(random() * 2 ** 30));
      return value & ((1n << BigInt(bits)) - 1n);
    };
    // A number, leaning to the edges of a felt and of a u256's halves.
    const number = (max: bigint) => {
      const value = pick([0n, 1n, (1n << 128n) - 1n, 1n << 128n, max - 1n, max, big(64), big(128), big(250), big(256)]);
      return value > max ? max : value;
    };
    const written = (value: bigint) => (random() < 0.5 ? value.toString() : pick([toHex(value), `0x${value.toString(16).toUpperCase()}`, `0x00${value.toString(16)}`]));
    const name = () => pick(["transfer", "swap", "clear", "clear_minimum", "multi_multihop_swap", "approve", "mint", "_x9"]);
    const address = () => written(pick([1n, big(120), big(250), (1n << 251n) - 1n])).replace(/^(?!0x)/, "0x0");
    const entry = (): Entry => ({
      contract: toHex(BigInt(address())),
      entrypoint: name(),
      calldata: Array.from({ length: Math.floor(random() * 5) }, () => (random() < 0.3 ? `u256:${written(number(U256_MAX))}` : written(number(FELT_MAX)))),
    });
    let read = 0;
    let refused = 0;
    for (let run = 0; run < RUNS; run++) {
      const entries = Array.from({ length: 1 + Math.floor(random() * 4) }, entry);
      // Half the rounds change a few characters of the file, as a bot's mistake or a hostile file would.
      let json = JSON.stringify(entries);
      if (random() < 0.5) {
        const chars = [...json];
        for (let change = 0; change < 1 + Math.floor(random() * 3); change++) chars[Math.floor(random() * chars.length)] = pick([..."0123456789abcdefx-+ .:u_\"", "256", "e9"]);
        json = chars.join("");
      }
      let file: unknown;
      try {
        file = JSON.parse(json);
      } catch {
        continue;
      }
      let calls: Call[];
      try {
        calls = callsFrom(file);
      } catch (error) {
        // The CLI refuses the file as usage, and nothing is signed.
        expect(error, json).toBeInstanceOf(CliError);
        expect((error as CliError).code, json).toBe("usage");
        refused++;
        continue;
      }
      read++;
      const taken = file as Entry[];
      // Every value the CLI took is a number to starknet.js too, and the same one, within a felt.
      calls.forEach((call, at) => {
        const item = taken[at]!;
        expect(call.to, json).toBe(BigInt(num.toBigInt(item.contract)));
        expect(call.selector, json).toBe(BigInt(hash.getSelectorFromName(item.entrypoint)));
        expect(call.calldata, json).toEqual((item.calldata ?? []).flatMap(byStarknetJs));
        for (const felt of [call.to, ...call.calldata]) expect(felt >= 0n && felt <= FELT_MAX, json).toBe(true);
      });
      // The transaction's calldata, as the library writes it and as starknet.js writes it for the same file.
      expect(executeCalldata(calls), json).toEqual(executeByStarknetJs(taken.map((item) => ({ ...item, calldata: item.calldata ?? [] }))));

      // The session's check reads the same calls: it passes exactly where every call's contract and method are among those allowed.
      const allowedOnes = taken.filter(() => random() < 0.7).map((item) => ({ contract: BigInt(item.contract), selector: selector(item.entrypoint) }));
      const session: Session = { expiresAt: 0n, allowedMethods: allowedOnes, allowedMessages: [], spendingLimits: [], feeLimit: { amount: 1n, period: 0n }, metadata: "", sessionKey: 1n, pool: 0n };
      const every = taken.every((item) => allowedOnes.some((one) => one.contract === BigInt(num.toBigInt(item.contract)) && one.selector === BigInt(hash.getSelectorFromName(item.entrypoint))));
      let passed = true;
      try {
        sessionProofs(session, calls);
      } catch (error) {
        expect(error, json).toBeInstanceOf(MethodNotAllowedError);
        passed = false;
      }
      expect(passed, json).toBe(every);
    }
    // The rounds must reach both files the CLI reads and files it refuses, or the checks above ran on nothing.
    expect(read).toBeGreaterThan(RUNS / 4);
    expect(refused).toBeGreaterThan(RUNS / 20);
  });
});

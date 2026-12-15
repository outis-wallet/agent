/** The largest felt, which is the field's prime less one. */
const FELT_MAX = (1n << 251n) + 17n * (1n << 192n);
const U256_MAX = (1n << 256n) - 1n;
const NUMBER = /^(0x[0-9a-fA-F]+|[0-9]+)$/;

/**
 * A number of the calldata, written in decimal digits or as 0x and hex digits, and no more than `max`.
 * Anything else is refused. `BigInt` alone reads "" and "u256:" as 0, takes "-1" and spaces, and has no
 * upper bound, so until 2026-12-08 such a value went out as calldata.
 */
function numberIn(text: string, max: bigint): bigint {
  if (!NUMBER.test(text)) throw new SyntaxError(`"${text}" isn't a number`);
  const value = BigInt(text);
  if (value > max) throw new RangeError(`${text} is too large`);
  return value;
}

function felt(text: string): bigint[] {
  // u256:N splits a number into its two felts, as Cairo serializes a u256
  if (text.startsWith("u256:")) {
    const value = numberIn(text.slice(5), U256_MAX);
    return [value & ((1n << 128n) - 1n), value >> 128n];
  }
  return [numberIn(text, FELT_MAX)];
}

export function parseCalldata(args: string[]): bigint[] {
  return args.flatMap(felt);
}

import { PrivacyPoolABI } from "@starkware-libs/starknet-privacy-sdk/abi";
import { compute_nullifier } from "@starkware-libs/starknet-privacy-sdk/utils/hashes";
import { CallData, type CairoCustomEnum, type CairoOption } from "starknet";

// What stands between a private command and the account's signature, and between the prover's answer
// and the account's transaction. The command says what the user's bot asked for (a deposit, a private
// send or a withdrawal, of one token and amount). The SDK builds the pool's actions for it, and a
// prover answers with the call to send. Both are decoded here and compared with what was asked, so
// that the session key signs nothing else and the account sends nothing else:
//
//   - `checkSigned` reads the `compile_actions` calldata the session key is about to sign.
//   - `checkAnswer` reads the `apply_actions` calldata the prover answered with, and ties it to what
//     was signed by the nullifiers of the notes the signed actions spend.
//
// Each is decoded with the pool's ABI, written again from what was decoded, and refused unless that
// is felt for felt what was given: nothing rides along that this file didn't read.

/** What a private command asks for. `recipient` is the account itself for a deposit. */
export type Asked = { kind: "deposit" | "send" | "withdraw"; account: bigint; token: bigint; amount: bigint; recipient: bigint };

/** What the signed actions commit to, for the answer to be checked against. */
export type Signed = { nullifiers: bigint[]; notesCreated: number };

export class PoolCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoolCheckError";
  }
}

const abi = new CallData(PrivacyPoolABI);
const CLIENT_ACTIONS = "core::array::Span::<privacy::actions::ClientAction>";
const SERVER_ACTIONS = "core::array::Span::<privacy::actions::ServerAction>";
const SCREENING = "core::option::Option::<privacy::snip12::ScreeningAttestation>";

type Action = { kind: string; input: Record<string, unknown> };

const refuse = (message: string): never => {
  throw new PoolCheckError(message);
};
const hex = (value: bigint) => `0x${value.toString(16)}`;
const felt = (value: unknown): bigint => BigInt(value as bigint | string | number);
const same = (left: bigint[], right: bigint[]) => left.length === right.length && left.every((value, index) => value === right[index]);

function actionsOf(decoded: unknown): Action[] {
  return (decoded as CairoCustomEnum[]).map((action) => ({ kind: action.activeVariant(), input: action.unwrap() as Record<string, unknown> }));
}

/** The ones of `kind`, and their inputs. */
const of = (actions: Action[], kind: string) => actions.filter((action) => action.kind === kind).map((action) => action.input);

/**
 * Checks the `compile_actions(user_addr, user_private_key, client_actions)` calldata the session key
 * is asked to sign: it is this account's, with the viewing key kept for it, and its actions are the
 * command's and nothing more. Returns what the answer has to match.
 */
export function checkSigned(calldata: bigint[], asked: Asked, viewingKey: bigint): Signed {
  const [user, key, ...rest] = calldata;
  if (user === undefined || key === undefined) return refuse("The action to sign can't be read");
  if (user !== asked.account) refuse("The action to sign is another account's");
  if (key !== viewingKey) refuse("The action to sign carries another viewing key than the account's");
  let decoded: unknown;
  try {
    decoded = abi.decodeParameters(CLIENT_ACTIONS, rest.map(hex));
  } catch {
    return refuse("The action to sign can't be read");
  }
  const written = CallData.compile(abi.compile("compile_actions", { user_addr: user, user_private_key: key, client_actions: decoded } as never)).map(felt);
  if (!same(written, calldata)) refuse("The action to sign holds more than could be read");
  const actions = actionsOf(decoded);

  const known = ["OpenChannel", "OpenSubchannel", "CreateEncNote", "Deposit", "UseNote", "Withdraw"];
  for (const { kind } of actions) {
    // Never a viewing key registration (the user's to make, once), never a call to another contract,
    // never a note left open for one to fill.
    if (!known.includes(kind)) refuse(`The action to sign holds a step this command never makes (${kind})`);
  }

  const deposits = of(actions, "Deposit");
  const withdrawals = of(actions, "Withdraw");
  if (asked.kind === "deposit") {
    if (deposits.length !== 1 || felt(deposits[0]!.token) !== asked.token || felt(deposits[0]!.amount) !== asked.amount) refuse("The action to sign doesn't deposit what was asked");
  } else if (deposits.length !== 0) refuse("The action to sign deposits, which wasn't asked");
  if (asked.kind === "withdraw") {
    const [one] = withdrawals;
    if (withdrawals.length !== 1 || felt(one!.to_addr) !== asked.recipient || felt(one!.token) !== asked.token || felt(one!.amount) !== asked.amount) refuse("The action to sign doesn't withdraw what was asked");
  } else if (withdrawals.length !== 0) refuse("The action to sign withdraws, which wasn't asked");

  // Private notes go to the account itself (what it deposits, and what is left of the notes it
  // spends), and for a private send one of them goes to the recipient, for the amount asked.
  const notes = of(actions, "CreateEncNote");
  const toOthers = notes.filter((note) => felt(note.recipient_addr) !== asked.account);
  if (notes.some((note) => felt(note.token) !== asked.token)) refuse("The action to sign makes a note of another token");
  if (asked.kind === "send" && asked.recipient !== asked.account) {
    if (toOthers.length !== 1 || felt(toOthers[0]!.recipient_addr) !== asked.recipient || felt(toOthers[0]!.amount) !== asked.amount) refuse("The action to sign doesn't send what was asked to the recipient");
  } else if (toOthers.length !== 0) refuse("The action to sign sends to someone, which wasn't asked");
  if (asked.kind === "send" && asked.recipient === asked.account && !notes.some((note) => felt(note.amount) === asked.amount)) refuse("The action to sign doesn't send what was asked");

  // Channels are opened to whoever a note goes to, and to nobody else.
  for (const channel of [...of(actions, "OpenChannel"), ...of(actions, "OpenSubchannel")]) {
    const to = felt(channel.recipient_addr);
    if (to !== asked.account && !(asked.kind === "send" && to === asked.recipient)) refuse("The action to sign opens a channel to someone the command doesn't name");
  }
  const used = of(actions, "UseNote");
  if (used.some((note) => felt(note.token) !== asked.token)) refuse("The action to sign spends a note of another token");
  if (asked.kind !== "deposit" && used.length === 0) refuse("The action to sign spends no note");

  const nullifiers = used.map((note) => compute_nullifier(felt(note.channel_key), felt(note.token), Number(felt(note.index)), viewingKey) as bigint);
  return { nullifiers, notesCreated: notes.length };
}

/**
 * Checks the `apply_actions(actions, screening)` calldata the prover answered with, before the account
 * sends it: it moves in and out of the pool exactly what was asked, calls nothing, registers nothing,
 * and spends the notes the signed actions spend and no others. Returns whether a screening came with it.
 */
export function checkAnswer(calldata: bigint[], asked: Asked, signed: Signed): { screened: boolean } {
  let decoded: unknown[];
  try {
    decoded = abi.decodeParameters([SERVER_ACTIONS, SCREENING], calldata.map(hex)) as unknown[];
  } catch {
    return refuse("The prover's answer can't be read");
  }
  const [span, screening] = decoded as [unknown, CairoOption<unknown>];
  const written = CallData.compile(abi.compile("apply_actions", { actions: span, screening } as never)).map(felt);
  if (!same(written, calldata)) refuse("The prover's answer holds more than could be read");
  const actions = actionsOf(span);

  for (const kind of ["Invoke", "InvokeWithComputation", "EmitViewingKeySet", "EmitOpenNoteCreated"]) {
    if (of(actions, kind).length !== 0) refuse(`The prover's answer holds a step this command never makes (${kind})`);
  }
  const taken = of(actions, "TransferFrom");
  if (asked.kind === "deposit") {
    const [one] = taken;
    if (taken.length !== 1 || felt(one!.from_addr) !== asked.account || felt(one!.token) !== asked.token || felt(one!.amount) !== asked.amount) refuse("The prover's answer doesn't take the deposit that was asked");
  } else if (taken.length !== 0) refuse("The prover's answer takes a deposit, which wasn't asked");
  const paid = of(actions, "TransferTo");
  if (asked.kind === "withdraw") {
    const [one] = paid;
    if (paid.length !== 1 || felt(one!.to_addr) !== asked.recipient || felt(one!.token) !== asked.token || felt(one!.amount) !== asked.amount) refuse("The prover's answer doesn't pay out the withdrawal that was asked");
  } else if (paid.length !== 0) refuse("The prover's answer pays out of the pool, which wasn't asked");

  // The notes it spends are the ones the session key signed for: this is what makes it the answer to
  // this action and not a proof of someone else's, or of an earlier one.
  const spent = of(actions, "EmitNoteUsed").map((note) => felt(note.nullifier)).sort();
  if (!same(spent, [...signed.nullifiers].sort())) refuse("The prover's answer spends other notes than the action that was signed");
  if (of(actions, "EmitEncNoteCreated").length !== signed.notesCreated) refuse("The prover's answer makes other notes than the action that was signed");
  return { screened: screening.isSome() };
}

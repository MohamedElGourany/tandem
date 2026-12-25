/**
 * The binary update format. spec/FORMAT.md is the reference, and the server has
 * its own implementation in server/src/wire.rs. Both must pass spec/vectors.json.
 */

/** Names one character: the clock'th operation of a client. */
export interface Id {
  client: number;
  clock: number;
}

/**
 * Inserts `len` characters. The first one is a child of `parent` on the given
 * side, every other one is the right child of the character before it.
 */
export interface InsertOp {
  kind: "insert";
  client: number;
  clock: number;
  /** In characters (code points), not in UTF-16 units. */
  len: number;
  text: string;
  side: "left" | "right";
  /** null is the start of the document, which only has right children. */
  parent: Id | null;
}

/** Deletes `len` characters of one client: target, target + step, and so on. */
export interface DeleteOp {
  kind: "delete";
  client: number;
  clock: number;
  len: number;
  target: Id;
  step: 1 | -1;
}

export type Op = InsertOp | DeleteOp;

/** For each client, the number of its operations that are known. */
export type StateVector = Map<number, number>;

export class FormatError extends Error {
  override name = "FormatError";
}

export const VERSION = 1;
export const MAX_CLOCK = 2 ** 40;
export const MAX_CLIENT = Number.MAX_SAFE_INTEGER;

const KIND = 0b0000_0011;
const INSERT_RIGHT = 0;
const INSERT_LEFT = 1;
const DELETE_FORWARD = 2;
const DELETE_BACKWARD = 3;
const OTHER_AUTHOR = 0b0000_0100;
const CONTINUES = 0b0000_1000;
const OTHER_CLIENT = 0b0001_0000;
const LENGTH_SHIFT = 5;
const MAX_SHORT_LENGTH = 7;

/** The number of characters in a well-formed string. */
export function countChars(text: string): number {
  let n = text.length;
  for (let i = 0; i < text.length; i++) {
    if ((text.charCodeAt(i) & 0xfc00) === 0xd800) n--;
  }
  return n;
}

/** The UTF-16 offset of the `chars`th character. `len` is the length of the text in characters. */
export function unitOffset(text: string, len: number, chars: number): number {
  if (text.length === len) return chars;
  let unit = 0;
  for (let i = 0; i < chars; i++) unit += (text.charCodeAt(unit) & 0xfc00) === 0xd800 ? 2 : 1;
  return unit;
}

// Changing operations

/** The part of an operation that starts `skip` characters in. */
export function dropFirst(op: Op, skip: number): Op {
  if (skip === 0) return op;
  const clock = op.clock + skip;
  const len = op.len - skip;
  if (op.kind === "delete") {
    return { ...op, clock, len, target: { client: op.target.client, clock: op.target.clock + skip * op.step } };
  }
  return {
    ...op,
    clock,
    len,
    text: op.text.slice(unitOffset(op.text, op.len, skip)),
    side: "right",
    parent: { client: op.client, clock: clock - 1 },
  };
}

/** The first `len` characters of an operation. */
export function takeFirst(op: Op, len: number): Op {
  if (len === op.len) return op;
  if (op.kind === "delete") return { ...op, len };
  return { ...op, len, text: op.text.slice(0, unitOffset(op.text, op.len, len)) };
}

function continuesInsert(op: InsertOp): boolean {
  return op.side === "right" && op.parent?.client === op.client && op.parent.clock === op.clock - 1;
}

/** Joins `next` onto `op` if the two can be written as one, and says whether it did. */
function join(op: Op, next: Op): boolean {
  if (next.client !== op.client || next.clock !== op.clock + op.len) return false;
  if (op.kind === "insert") {
    if (next.kind !== "insert" || !continuesInsert(next)) return false;
    op.text += next.text;
  } else {
    if (next.kind !== "delete" || next.target.client !== op.target.client) return false;
    const step = next.target.clock - (op.target.clock + (op.len - 1) * op.step);
    if (step !== 1 && step !== -1) return false;
    if ((op.len > 1 && op.step !== step) || (next.len > 1 && next.step !== step)) return false;
    op.step = step;
  }
  op.len += next.len;
  return true;
}

/** Collects operations in order and joins neighbours where it can. */
export class OpList {
  readonly ops: Op[] = [];

  push(op: Op): void {
    const last = this.ops.at(-1);
    if (last && join(last, op)) return;
    this.ops.push({ ...op });
  }
}

/**
 * Splits operations into groups that each encode to roughly `maxBytes` or less,
 * so that a large paste fits into the message size of the server.
 */
export function splitOps(ops: Iterable<Op>, maxBytes: number): Op[][] {
  const overhead = 48; // more than an operation needs with new clients and long numbers
  const limit = Math.max(maxBytes, 2 * overhead);
  const groups: Op[][] = [];
  let group: Op[] = [];
  let room = limit;
  for (let op of ops) {
    for (;;) {
      const perChar = op.kind === "insert" ? 4 : 0;
      const fits = perChar === 0 ? op.len : Math.floor((room - overhead) / perChar);
      if (room >= overhead && fits >= op.len) {
        group.push(op);
        room -= overhead + op.len * perChar;
        break;
      }
      if (fits > 0 && group.length === 0) {
        groups.push([takeFirst(op, fits)]);
        op = dropFirst(op, fits);
      } else {
        groups.push(group);
        group = [];
        room = limit;
      }
    }
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

// Writing

class Writer {
  private bytes = new Uint8Array(64);
  private at = 0;

  private reserve(n: number): void {
    if (this.at + n <= this.bytes.length) return;
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.at + n));
    grown.set(this.bytes.subarray(0, this.at));
    this.bytes = grown;
  }

  byte(value: number): void {
    this.reserve(1);
    this.bytes[this.at++] = value;
  }

  /** LEB128: seven bits per byte, lowest first. */
  varint(value: number): void {
    this.reserve(8);
    while (value >= 128) {
      this.bytes[this.at++] = (value % 128) | 128;
      value = Math.floor(value / 128);
    }
    this.bytes[this.at++] = value;
  }

  signed(value: number): void {
    this.varint(value >= 0 ? value * 2 : -value * 2 - 1);
  }

  raw(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.bytes.set(bytes, this.at);
    this.at += bytes.length;
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.bytes.slice(0, this.at);
  }
}

/** The operations of each client must follow one another without gaps. */
export function encodeUpdate(ops: readonly Op[]): Uint8Array<ArrayBuffer> {
  const authors = new Map<number, { index: number; start: number; next: number }>();
  for (const op of ops) {
    const author = authors.get(op.client);
    if (!author) authors.set(op.client, { index: authors.size, start: op.clock, next: op.clock + op.len });
    else if (author.next !== op.clock) throw new Error("operations of a client must be contiguous");
    else author.next += op.len;
  }
  const others = new Map<number, number>();
  const indexOf = (client: number): number => {
    const index = authors.get(client)?.index ?? others.get(client);
    if (index !== undefined) return index;
    others.set(client, authors.size + others.size);
    return authors.size + others.size - 1;
  };

  const body = new Writer();
  const last: number[] = [];
  let text = "";
  let author = 0;
  for (const op of ops) {
    const index = indexOf(op.client);
    const continues = op.kind === "insert" && continuesInsert(op);
    const reference = op.kind === "insert" ? op.parent : op.target;
    let head: number;
    if (op.kind === "insert") head = op.side === "right" ? INSERT_RIGHT : INSERT_LEFT;
    else head = op.step === 1 || op.len === 1 ? DELETE_FORWARD : DELETE_BACKWARD;
    if (index !== author) head |= OTHER_AUTHOR;
    if (continues) head |= CONTINUES;
    else if (reference?.client !== op.client) head |= OTHER_CLIENT;
    if (op.len <= MAX_SHORT_LENGTH) head |= op.len << LENGTH_SHIFT;
    body.byte(head);
    if (op.len > MAX_SHORT_LENGTH) body.varint(op.len - MAX_SHORT_LENGTH - 1);
    if (index !== author) body.varint(index);
    author = index;
    if (!continues) {
      const refIndex = reference ? indexOf(reference.client) : -1;
      if (head & OTHER_CLIENT) body.varint(refIndex + 1);
      if (reference) {
        body.signed(reference.clock - (last[refIndex] ?? 0));
        last[refIndex] = reference.clock;
      }
    }
    if (op.kind === "insert") {
      last[index] = op.clock + op.len - 1;
      text += op.text;
    } else {
      last[indexOf(op.target.client)] = op.target.clock + (op.len - 1) * op.step;
    }
  }

  const out = new Writer();
  out.byte(VERSION);
  out.varint(authors.size);
  for (const [client, { start }] of authors) {
    out.varint(client);
    out.varint(start);
  }
  out.varint(others.size);
  for (const client of others.keys()) out.varint(client);
  out.varint(ops.length);
  out.raw(body.finish());
  out.raw(new TextEncoder().encode(text));
  return out.finish();
}

export function encodeState(state: StateVector): Uint8Array<ArrayBuffer> {
  const out = new Writer();
  out.byte(VERSION);
  const entries = [...state].filter(([, clock]) => clock > 0).sort((a, b) => a[0] - b[0]);
  out.varint(entries.length);
  for (const [client, clock] of entries) {
    out.varint(client);
    out.varint(clock);
  }
  return out.finish();
}

// Reading. Nothing here trusts its input: every length is checked before it is used.

class Reader {
  at = 0;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get left(): number {
    return this.bytes.length - this.at;
  }

  byte(): number {
    const value = this.bytes[this.at];
    if (value === undefined) throw new FormatError("ends too early");
    this.at++;
    return value;
  }

  varint(max: number): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = this.byte();
      value += (byte & 127) * scale;
      if (value > max) throw new FormatError("number too large");
      if (byte < 128) {
        if (byte === 0 && scale > 1) throw new FormatError("number is not in its shortest form");
        return value;
      }
      scale *= 128;
      if (scale > max) throw new FormatError("number too large");
    }
  }

  signed(): number {
    const value = this.varint(MAX_CLOCK * 2);
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }

  /** A number of items that each take at least `size` bytes. */
  count(size: number): number {
    const value = this.varint(MAX_CLOCK);
    if (value * size > this.left) throw new FormatError("ends too early");
    return value;
  }

  version(): void {
    const version = this.byte();
    if (version !== VERSION) throw new FormatError(`unknown version ${version}`);
  }
}

// Without ignoreBOM the decoder would drop a leading U+FEFF, and with it a character.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeUpdate(bytes: Uint8Array): Op[] {
  const input = new Reader(bytes);
  input.version();
  const clients: number[] = [];
  const next: number[] = [];
  const authorCount = input.count(2);
  for (let i = 0; i < authorCount; i++) {
    clients.push(input.varint(MAX_CLIENT));
    next.push(input.varint(MAX_CLOCK));
  }
  const otherCount = input.count(1);
  for (let i = 0; i < otherCount; i++) clients.push(input.varint(MAX_CLIENT));
  if (new Set(clients).size !== clients.length) throw new FormatError("client listed twice");

  const ops: Op[] = [];
  const last = new Array<number>(clients.length).fill(0);
  const opCount = input.count(1);
  let author = 0;
  let inserted = 0;
  for (let i = 0; i < opCount; i++) {
    const head = input.byte();
    const kind = head & KIND;
    const isInsert = kind === INSERT_RIGHT || kind === INSERT_LEFT;
    const len = head >> LENGTH_SHIFT || input.varint(MAX_CLOCK) + MAX_SHORT_LENGTH + 1;
    if (head & OTHER_AUTHOR) author = input.varint(MAX_CLOCK);
    if (author >= authorCount) throw new FormatError("unknown author");
    const client = clients[author]!;
    const clock = next[author]!;
    if (clock + len > MAX_CLOCK) throw new FormatError("clock too large");
    next[author] = clock + len;

    let ref = author;
    let refClock = clock - 1;
    if (head & CONTINUES) {
      if (kind !== INSERT_RIGHT || head & OTHER_CLIENT || clock === 0) throw new FormatError("nothing to continue");
    } else {
      if (head & OTHER_CLIENT) ref = input.varint(MAX_CLOCK) - 1;
      if (ref >= clients.length) throw new FormatError("unknown client");
      if (ref === -1) {
        if (kind !== INSERT_RIGHT) throw new FormatError("nothing comes before the start");
      } else {
        refClock = last[ref]! + input.signed();
        if (refClock < 0 || refClock >= MAX_CLOCK) throw new FormatError("bad reference");
        // An operation cannot refer to itself or to a later one of its author.
        if (ref === author && refClock >= clock) throw new FormatError("reference into the future");
        last[ref] = refClock;
      }
    }

    if (isInsert) {
      const parent = ref === -1 ? null : { client: clients[ref]!, clock: refClock };
      ops.push({ kind: "insert", client, clock, len, text: "", side: kind === INSERT_RIGHT ? "right" : "left", parent });
      last[author] = clock + len - 1;
      inserted += len;
    } else {
      const step = kind === DELETE_FORWARD ? 1 : -1;
      const end = refClock + (len - 1) * step;
      if (end < 0 || end >= MAX_CLOCK) throw new FormatError("bad reference");
      if (ref === author && end >= clock) throw new FormatError("reference into the future");
      ops.push({ kind: "delete", client, clock, len, target: { client: clients[ref]!, clock: refClock }, step });
      last[ref] = end;
    }
  }

  if (inserted > input.left) throw new FormatError("text is too short");
  let text: string;
  try {
    text = utf8.decode(bytes.subarray(input.at));
  } catch {
    throw new FormatError("text is not UTF-8");
  }
  if (text.includes("\r")) throw new FormatError("text contains a carriage return");
  const total = countChars(text);
  if (total !== inserted) throw new FormatError("text has the wrong length");
  const plain = total === text.length;
  let at = 0;
  for (const op of ops) {
    if (op.kind !== "insert") continue;
    let end = at + op.len;
    if (!plain) {
      end = at;
      for (let n = 0; n < op.len; n++) end += (text.charCodeAt(end) & 0xfc00) === 0xd800 ? 2 : 1;
    }
    op.text = text.slice(at, end);
    at = end;
  }
  return ops;
}

export function decodeState(bytes: Uint8Array): StateVector {
  const input = new Reader(bytes);
  input.version();
  const state: StateVector = new Map();
  const count = input.count(2);
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const client = input.varint(MAX_CLIENT);
    if (client <= previous) throw new FormatError("clients are not in order");
    previous = client;
    const clock = input.varint(MAX_CLOCK);
    if (clock === 0) throw new FormatError("empty entry");
    state.set(client, clock);
  }
  if (input.left > 0) throw new FormatError("trailing bytes");
  return state;
}

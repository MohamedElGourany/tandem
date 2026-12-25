/**
 * A text that several people can edit at once, based on the Fugue algorithm by
 * Matthew Weidner and Martin Kleppmann. DESIGN.md explains how it works and why
 * all copies end up equal.
 *
 * Positions in this API are UTF-16 offsets, as in a JavaScript string. Inside,
 * everything is counted in characters (code points), so that an emoji is one
 * element and can never be cut in half.
 */

import { Order, type Branch, type Item } from "./order.ts";
import {
  countChars,
  decodeUpdate,
  dropFirst,
  encodeUpdate,
  MAX_CLIENT,
  OpList,
  splitOps,
  takeFirst,
  unitOffset,
  type DeleteOp,
  type Id,
  type InsertOp,
  type Op,
  type StateVector,
} from "./wire.ts";

/**
 * A run of characters that one client typed one after the other. Each character
 * after the first is the right child of the one before it, so only the first
 * character can have left children and only the last can have others on its right.
 * A block is split wherever that would stop being true.
 */
export class Block implements Item {
  node: Branch | null = null;
  readonly log: ClientLog;
  readonly clock: number;
  len: number;
  text: string;
  deleted = false;
  readonly side: "left" | "right";
  /** The log of the parent character, or null for the start of the document. */
  readonly parentLog: ClientLog | null;
  readonly parentClock: number;
  /** Blocks whose first character is a child of our first or last one, by ascending id. */
  leftChildren: Block[] | null = null;
  rightChildren: Block[] | null = null;

  constructor(
    log: ClientLog,
    clock: number,
    len: number,
    text: string,
    side: "left" | "right",
    parentLog: ClientLog | null,
    parentClock: number,
  ) {
    this.log = log;
    this.clock = clock;
    this.len = len;
    this.text = text;
    this.side = side;
    this.parentLog = parentLog;
    this.parentClock = parentClock;
  }

  get size(): number {
    return this.deleted ? 0 : this.text.length;
  }

  get end(): number {
    return this.clock + this.len;
  }
}

/** A run of deletions. The characters stay in their blocks, marked as deleted. */
class Deletion {
  readonly clock: number;
  len: number;
  readonly targetLog: ClientLog;
  readonly target: number;
  step: 1 | -1;

  constructor(clock: number, len: number, targetLog: ClientLog, target: number, step: 1 | -1) {
    this.clock = clock;
    this.len = len;
    this.targetLog = targetLog;
    this.target = target;
    this.step = step;
  }

  get end(): number {
    return this.clock + this.len;
  }
}

/** Everything one client has done, without gaps and sorted by clock. */
export class ClientLog {
  readonly client: number;
  readonly runs: (Block | Deletion)[] = [];
  /** The clock of the next operation, so also the number of operations. */
  next = 0;

  constructor(client: number) {
    this.client = client;
  }

  /** The index of the run that contains `clock`, which must be below `next`. */
  indexOf(clock: number): number {
    let low = 0;
    let high = this.runs.length - 1;
    if (clock >= this.runs[high]!.clock) return high;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.runs[middle]!.clock <= clock) low = middle;
      else high = middle - 1;
    }
    return low;
  }
}

/** A place between two characters that stays there while others edit. */
export type Anchor = "start" | "end" | { client: number; clock: number; side: "before" | "after" };

/** One replacement in the text. Later changes in a list build on earlier ones. */
export interface TextChange {
  at: number;
  removed: number;
  inserted: string;
}

export type Origin = "local" | "undo" | "remote";
export type Listener = (changes: readonly TextChange[], origin: Origin) => void;

/** A stretch of operations of one client, in the order in which this copy applied them. */
export interface JournalEntry {
  log: ClientLog;
  start: number;
  end: number;
  /** The number of operations in all entries before this one. */
  at: number;
}

export interface DocOptions {
  /** Must never be used twice for a document, not even after a restart. */
  client?: number;
}

export function randomClient(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2)) as unknown as [number, number];
  return ((high & 0x1fffff) * 2 ** 32 + low) % MAX_CLIENT;
}

export class Doc {
  readonly client: number;
  /** @internal */
  readonly logs = new Map<number, ClientLog>();
  /** @internal */
  readonly order = new Order<Block>();
  /** @internal */
  readonly journal: JournalEntry[] = [];

  /** An invisible character that everything else descends from. */
  private readonly root = new Block(new ClientLog(-1), 0, 1, "", "right", null, 0);
  private readonly self: ClientLog;
  /** Operations that arrived before something they depend on, by client and clock. */
  private readonly waiting = new Map<number, Op[]>();
  private readonly listeners = new Set<Listener>();
  private changes: TextChange[] = [];
  private depth = 0;

  constructor(options: DocOptions = {}) {
    this.client = options.client ?? randomClient();
    this.root.deleted = true;
    this.order.insertFirst(this.root);
    this.self = this.log(this.client);
  }

  /** The length of the text in UTF-16 units. */
  get length(): number {
    return this.order.size;
  }

  /** The number of operations applied so far. Every inserted or deleted character is one. */
  get operations(): number {
    const last = this.journal.at(-1);
    return last ? last.at + last.end - last.start : 0;
  }

  /** The number of blocks, which is what most costs depend on. */
  get blocks(): number {
    let count = 0;
    for (const _ of this.order) count++;
    return count - 1;
  }

  /** True while operations are held back because an earlier one is missing. */
  get incomplete(): boolean {
    return this.waiting.size > 0;
  }

  toString(): string {
    let text = "";
    for (const block of this.order) if (!block.deleted) text += block.text;
    return text;
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Runs several edits and reports them to listeners as one. */
  transact<T>(edits: () => T, origin: Origin = "local"): T {
    this.depth++;
    try {
      return edits();
    } finally {
      this.depth--;
      if (this.depth === 0) {
        const changes = this.changes;
        this.changes = [];
        if (changes.length > 0) for (const listener of this.listeners) listener(changes, origin);
      }
    }
  }

  // Editing

  /** Inserts text at a position. Line breaks become "\n" and broken surrogates U+FFFD. */
  insert(at: number, text: string): void {
    if (at < 0 || at > this.length) throw new RangeError(`position ${at} is outside 0..${this.length}`);
    const clean = text.replace(/\r\n?/g, "\n").toWellFormed();
    if (clean === "") return;
    if (at === 0) return this.insertBehind(this.root, 0, clean);
    const { item, offset } = this.order.at(at - 1);
    let char = this.charAt(item, offset);
    // Between the halves of a surrogate pair: go in front of the pair.
    if (unitOffset(item.text, item.len, char + 1) > offset + 1) char--;
    if (char < 0) return this.insert(at - 1, clean);
    this.insertBehind(item, char, clean);
  }

  /** Deletes text. If a side cuts through a surrogate pair, the whole pair goes. */
  delete(at: number, length: number): void {
    if (length < 0 || at < 0 || at + length > this.length) {
      throw new RangeError(`range ${at}..${at + length} is outside 0..${this.length}`);
    }
    if (length === 0) return;
    this.transact(() => {
      const targets: { log: ClientLog; from: number; to: number }[] = [];
      let left = length;
      let { item, offset } = this.order.at(at);
      for (;;) {
        const covered = Math.min(left, item.size - offset);
        if (covered > 0) {
          const from = item.clock + this.charAt(item, offset);
          const to = item.clock + this.charAt(item, offset + covered - 1) + 1;
          targets.push({ log: item.log, from, to });
          left -= covered;
        }
        if (left === 0) break;
        item = this.order.next(item)!;
        offset = 0;
      }
      for (const { log, from, to } of targets) this.deleteChars(log, from, to);
    });
  }

  /** @internal Inserts right behind a character, which may be a deleted one. */
  insertBehind(block: Block, char: number, text: string): void {
    // This is the rule of Fugue: become the right child of the character on the
    // left, unless it already has one. Then the next character has no left child
    // yet, so become that.
    let side: "left" | "right" = "right";
    let parent: Id | null = block === this.root ? null : { client: block.log.client, clock: block.clock + char };
    if (char < block.len - 1 || block.rightChildren) {
      side = "left";
      if (char < block.len - 1) {
        parent = { client: block.log.client, clock: block.clock + char + 1 };
      } else {
        const next = this.order.next(block)!;
        parent = { client: next.log.client, clock: next.clock };
      }
    }
    const len = countChars(text);
    this.transact(() =>
      this.integrate({ kind: "insert", client: this.client, clock: this.self.next, len, text, side, parent }),
    );
  }

  /** @internal Deletes characters by id, whether or not they are still visible. */
  deleteChars(log: ClientLog, from: number, to: number): void {
    const target = { client: log.client, clock: from };
    this.transact(() =>
      this.integrate({ kind: "delete", client: this.client, clock: this.self.next, len: to - from, target, step: 1 }),
    );
  }

  /** The character that contains a UTF-16 offset of a block. */
  private charAt(block: Block, offset: number): number {
    if (block.text.length === block.len) return offset;
    let char = -1;
    for (let unit = 0; unit <= offset; char++) unit += (block.text.charCodeAt(unit) & 0xfc00) === 0xd800 ? 2 : 1;
    return char;
  }

  // Exchanging updates

  /** What this copy has, to be compared with another one. */
  state(): StateVector {
    const state: StateVector = new Map();
    for (const log of this.logs.values()) if (log.next > 0) state.set(log.client, log.next);
    return state;
  }

  /**
   * The operations that a copy with the given state lacks, each one after those
   * it depends on. Nothing before the operation number `since` is looked at.
   */
  missing(state: StateVector, since = 0): Op[] {
    let low = 0;
    let high = this.journal.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const entry = this.journal[middle]!;
      if (entry.at + entry.end - entry.start <= since) low = middle + 1;
      else high = middle;
    }
    const list = new OpList();
    for (let i = low; i < this.journal.length; i++) {
      const { log, start, end, at } = this.journal[i]!;
      const from = Math.max(start + Math.max(0, since - at), state.get(log.client) ?? 0);
      if (from >= end) continue;
      for (let r = log.indexOf(from); r < log.runs.length && log.runs[r]!.clock < end; r++) {
        const run = log.runs[r]!;
        let op = toOp(log, run);
        if (run.end > end) op = takeFirst(op, end - run.clock);
        list.push(run.clock < from ? dropFirst(op, from - run.clock) : op);
      }
    }
    return list.ops;
  }

  /** What a copy with the given state lacks, as one binary update. */
  encode(state: StateVector = new Map()): Uint8Array<ArrayBuffer> {
    return encodeUpdate(this.missing(state));
  }

  /** The same, in several updates of limited size. They must be applied in order. */
  encodeSplit(state: StateVector, maxBytes: number, since = 0): Uint8Array<ArrayBuffer>[] {
    return splitOps(this.missing(state, since), maxBytes).map(encodeUpdate);
  }

  /**
   * Applies an update from another copy. Updates can come in any order and more
   * than once. Throws a FormatError and changes nothing if the bytes are damaged.
   */
  apply(update: Uint8Array): void {
    this.applyOps(decodeUpdate(update));
  }

  applyOps(ops: readonly Op[]): void {
    this.transact(() => {
      for (const op of ops) if (!this.tryIntegrate(op)) this.hold(op);
      if (this.waiting.size > 0) this.retryWaiting();
    }, "remote");
  }

  /** Applies the part of an operation that is new. False if something is missing first. */
  private tryIntegrate(op: Op): boolean {
    const known = this.logs.get(op.client)?.next ?? 0;
    if (op.clock + op.len <= known) return true;
    if (op.clock > known) return false;
    const rest = dropFirst(op, known - op.clock);
    if (rest.kind === "insert") {
      if (rest.parent && rest.parent.clock >= (this.logs.get(rest.parent.client)?.next ?? 0)) return false;
    } else {
      const highest = rest.step === 1 ? rest.target.clock + rest.len - 1 : rest.target.clock;
      if (highest >= (this.logs.get(rest.target.client)?.next ?? 0)) return false;
    }
    this.integrate(rest);
    return true;
  }

  private hold(op: Op): void {
    const queue = this.waiting.get(op.client);
    if (!queue) this.waiting.set(op.client, [op]);
    else {
      let index = queue.length;
      while (index > 0 && queue[index - 1]!.clock > op.clock) index--;
      queue.splice(index, 0, op);
    }
  }

  /** Operations of a client apply in order, so only the first of each queue can be next. */
  private retryWaiting(): void {
    for (let progress = true; progress; ) {
      progress = false;
      for (const [client, queue] of this.waiting) {
        let done = 0;
        while (done < queue.length && this.tryIntegrate(queue[done]!)) done++;
        if (done === 0) continue;
        progress = true;
        if (done === queue.length) this.waiting.delete(client);
        else queue.splice(0, done);
      }
    }
  }

  // Integrating one operation. Everything it depends on is present, and it is the next of its client.

  private log(client: number): ClientLog {
    let log = this.logs.get(client);
    if (!log) this.logs.set(client, (log = new ClientLog(client)));
    return log;
  }

  private integrate(op: Op): void {
    const log = this.log(op.client);
    if (op.kind === "insert") this.integrateInsert(log, op);
    else this.integrateDelete(log, op);
    log.next += op.len;

    const last = this.journal.at(-1);
    if (last?.log === log) last.end = log.next;
    else this.journal.push({ log, start: op.clock, end: log.next, at: last ? last.at + last.end - last.start : 0 });
  }

  private integrateInsert(log: ClientLog, op: InsertOp): void {
    const { side, parent } = op;
    const previous = log.runs.at(-1);
    const continues = side === "right" && parent?.client === op.client && parent.clock === op.clock - 1;
    if (continues && previous instanceof Block && !previous.deleted && !previous.rightChildren) {
      // By far the most common case: the client goes on typing.
      const offset = previous.text.length;
      previous.text += op.text;
      previous.len += op.len;
      this.order.resized(previous, op.text.length);
      if (this.listeners.size > 0) this.report(this.order.positionOf(previous) + offset, 0, op.text);
      return;
    }

    const found = parent && this.findChar(parent);
    // A well-behaved client never names a parent that is not a character. If one
    // does, all copies must still agree, so the text goes to the start.
    const parentLog = found ? found.block.log : null;
    const block = new Block(log, op.clock, op.len, op.text, found ? side : "right", parentLog, found ? parent!.clock : 0);
    log.runs.push(block);
    if (block.side === "right") this.placeRight(found ? this.splitAfter(found) : this.root, block);
    else this.placeLeft(this.splitBefore(found!), block);
    if (this.listeners.size > 0) this.report(this.order.positionOf(block), 0, op.text);
    this.joinWithPrevious(block);
  }

  /** Adds a right child to the last character of a block. */
  private placeRight(parent: Block, block: Block): void {
    const siblings = (parent.rightChildren ??= []);
    const index = siblings.findIndex((sibling) => isBefore(block, sibling));
    if (index === 0 || siblings.length === 0) {
      this.order.insertAfter(parent, block);
      siblings.unshift(block);
    } else if (index > 0) {
      this.order.insertBefore(firstOf(siblings[index]!), block);
      siblings.splice(index, 0, block);
    } else {
      this.order.insertAfter(lastOf(siblings.at(-1)!), block);
      siblings.push(block);
    }
  }

  /** Adds a left child to the first character of a block. */
  private placeLeft(parent: Block, block: Block): void {
    const siblings = (parent.leftChildren ??= []);
    const index = siblings.findIndex((sibling) => isBefore(block, sibling));
    if (index === -1) {
      this.order.insertBefore(parent, block);
      siblings.push(block);
    } else {
      this.order.insertBefore(firstOf(siblings[index]!), block);
      siblings.splice(index, 0, block);
    }
  }

  private integrateDelete(log: ClientLog, op: DeleteOp): void {
    const targetLog = this.logs.get(op.target.client)!;
    const previous = log.runs.at(-1);
    if (previous instanceof Deletion && previous.targetLog === targetLog && op.len === 1) {
      const step = op.target.clock - (previous.target + (previous.len - 1) * previous.step);
      if (step === previous.step || (previous.len === 1 && step === -1)) {
        previous.step = step as 1 | -1;
        previous.len++;
      } else {
        log.runs.push(new Deletion(op.clock, op.len, targetLog, op.target.clock, op.step));
      }
    } else {
      log.runs.push(new Deletion(op.clock, op.len, targetLog, op.target.clock, op.step));
    }

    const last = op.target.clock + (op.len - 1) * op.step;
    const from = Math.min(op.target.clock, last);
    const to = Math.max(op.target.clock, last) + 1;
    for (let clock = from; clock < to; ) {
      const run = targetLog.runs[targetLog.indexOf(clock)]!;
      const end = Math.min(run.end, to);
      if (run instanceof Block && !run.deleted) this.markDeleted(run, clock - run.clock, end - run.clock);
      clock = end;
    }
  }

  private markDeleted(block: Block, from: number, to: number): void {
    if (to < block.len) this.split(block, to);
    const target = from > 0 ? this.split(block, from) : block;
    if (this.listeners.size > 0) this.report(this.order.positionOf(target), target.text.length, "");
    this.order.resized(target, -target.text.length);
    target.deleted = true;
    const index = target.log.indexOf(target.clock);
    const next = target.log.runs[index + 1];
    if (next instanceof Block) this.joinWithPrevious(next, index + 1);
    this.joinWithPrevious(target, index);
  }

  private report(at: number, removed: number, inserted: string): void {
    const last = this.changes.at(-1);
    if (last && inserted && at === last.at + last.inserted.length) last.inserted += inserted;
    else if (last && removed && !last.inserted && at === last.at) last.removed += removed;
    else if (last && removed && !last.inserted && at + removed === last.at) {
      last.at = at;
      last.removed += removed;
    } else this.changes.push({ at, removed, inserted });
  }

  // Blocks

  private findChar(id: Id): { block: Block; char: number } | null {
    const log = this.logs.get(id.client)!;
    const run = log.runs[log.indexOf(id.clock)]!;
    return run instanceof Block ? { block: run, char: id.clock - run.clock } : null;
  }

  /** The block that ends with the character. */
  private splitAfter({ block, char }: { block: Block; char: number }): Block {
    if (char < block.len - 1) this.split(block, char + 1);
    return block;
  }

  /** The block that starts with the character. */
  private splitBefore({ block, char }: { block: Block; char: number }): Block {
    return char > 0 ? this.split(block, char) : block;
  }

  /** Cuts a block in two and returns the second half. */
  private split(block: Block, char: number): Block {
    const { log } = block;
    const offset = unitOffset(block.text, block.len, char);
    const clock = block.clock + char;
    const rest = new Block(log, clock, block.len - char, block.text.slice(offset), "right", log, clock - 1);
    rest.deleted = block.deleted;
    rest.rightChildren = block.rightChildren;
    const sizeBefore = block.size;
    block.len = char;
    block.text = block.text.slice(0, offset);
    block.rightChildren = [rest];
    this.order.resized(block, block.size - sizeBefore);
    this.order.insertAfter(block, rest);
    log.runs.splice(log.indexOf(block.clock) + 1, 0, rest);
    return rest;
  }

  /** Undoes a split when nothing keeps the two halves apart any more. */
  private joinWithPrevious(block: Block, index = block.log.indexOf(block.clock)): void {
    const { log } = block;
    const previous = log.runs[index - 1];
    if (
      !(previous instanceof Block) ||
      previous.deleted !== block.deleted ||
      block.side !== "right" ||
      block.parentLog !== log ||
      block.parentClock !== block.clock - 1 ||
      block.leftChildren ||
      previous.rightChildren?.length !== 1
    ) {
      return;
    }
    this.order.remove(block);
    log.runs.splice(index, 1);
    const { size } = previous;
    previous.text += block.text;
    previous.len += block.len;
    previous.rightChildren = block.rightChildren;
    this.order.resized(previous, previous.size - size);
  }

  // Anchors

  /**
   * An anchor for a position. With "after" it stays behind the character on its
   * left, with "before" in front of the character on its right.
   */
  anchor(at: number, side: "before" | "after"): Anchor {
    if (at < 0 || at > this.length) throw new RangeError(`position ${at} is outside 0..${this.length}`);
    if (side === "after" && at === 0) return "start";
    if (side === "before" && at === this.length) return "end";
    const { item, offset } = this.order.at(side === "after" ? at - 1 : at);
    return { client: item.log.client, clock: item.clock + this.charAt(item, offset), side };
  }

  /** Where an anchor is now, or null if its character has not arrived yet. */
  resolve(anchor: Anchor): number | null {
    if (anchor === "start") return 0;
    if (anchor === "end") return this.length;
    if (!(anchor.clock < (this.logs.get(anchor.client)?.next ?? 0))) return null;
    const found = this.findChar(anchor);
    if (!found) return null;
    const { block, char } = found;
    const start = this.order.positionOf(block);
    if (block.deleted) return start;
    return start + unitOffset(block.text, block.len, anchor.side === "after" ? char + 1 : char);
  }
}

function toOp(log: ClientLog, run: Block | Deletion): Op {
  const { clock, len } = run;
  if (run instanceof Block) {
    const parent = run.parentLog && { client: run.parentLog.client, clock: run.parentClock };
    return { kind: "insert", client: log.client, clock, len, text: run.text, side: run.side, parent };
  }
  const target = { client: run.targetLog.client, clock: run.target };
  return { kind: "delete", client: log.client, clock, len, target, step: run.step };
}

/** The order of siblings: any total order will do, as long as everyone uses the same. */
function isBefore(a: Block, b: Block): boolean {
  return a.log.client < b.log.client || (a.log === b.log && a.clock < b.clock);
}

/** The first block of the subtree that starts at a block. */
function firstOf(block: Block): Block {
  let first = block;
  while (first.leftChildren) first = first.leftChildren[0]!;
  return first;
}

/** The last block of the subtree that starts at a block. */
function lastOf(block: Block): Block {
  let last = block;
  while (last.rightChildren) last = last.rightChildren.at(-1)!;
  return last;
}

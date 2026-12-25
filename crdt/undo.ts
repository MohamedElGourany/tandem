/**
 * Undo and redo for the edits made through one Doc. Edits by others are never
 * touched. Undoing an insert deletes those characters. Undoing a deletion types
 * the text again in the same place, because a deleted character stays deleted.
 */

import { Block, type Anchor, type ClientLog, type Doc, type TextChange } from "./doc.ts";

/** The operations `from` up to `to` of our own client. */
interface Step {
  from: number;
  to: number;
}

interface Range {
  log: ClientLog;
  from: number;
  to: number;
}

/**
 * Remembers which new characters took the place of deleted ones. Without it, an
 * older step on the stack would refer to characters that were deleted and typed
 * again since, and undoing it would do nothing.
 */
class Replacements {
  private readonly byLog = new Map<ClientLog, { from: number; to: number; copy: number }[]>();

  add(log: ClientLog, from: number, to: number, copy: number): void {
    const entries = this.byLog.get(log) ?? [];
    this.byLog.set(log, entries);
    let index = entries.length;
    while (index > 0 && entries[index - 1]!.from > from) index--;
    entries.splice(index, 0, { from, to, copy });
  }

  /** Splits a range into the characters that stand for it today. */
  current(range: Range, own: ClientLog): Range[] {
    const result: Range[] = [];
    let at = range.from;
    for (const { from, to, copy } of this.byLog.get(range.log) ?? []) {
      const start = Math.max(at, from);
      const end = Math.min(range.to, to);
      if (start >= end) continue;
      if (at < start) result.push({ log: range.log, from: at, to: start });
      result.push(...this.current({ log: own, from: copy + start - from, to: copy + end - from }, own));
      at = end;
    }
    if (at < range.to) result.push({ log: range.log, from: at, to: range.to });
    return result;
  }
}

export interface UndoOptions {
  /** Edits next to each other are undone together if less than this many milliseconds lie between them. */
  pause?: number;
  now?: () => number;
}

export class UndoManager {
  private readonly doc: Doc;
  private readonly own: ClientLog;
  private readonly pause: number;
  private readonly now: () => number;
  private readonly undoStack: Step[] = [];
  private readonly redoStack: Step[] = [];
  private readonly replacements = new Replacements();
  private readonly stop: () => void;
  private seen: number;
  private lastEdit = -Infinity;
  /** Where the last edit ended. */
  private lastPlace: Anchor = "start";

  constructor(doc: Doc, options: UndoOptions = {}) {
    this.doc = doc;
    this.own = doc.logs.get(doc.client)!;
    this.pause = options.pause ?? 500;
    this.now = options.now ?? Date.now;
    this.seen = this.own.next;
    this.stop = doc.onChange((changes, origin) => {
      if (origin === "local") this.record(changes);
      this.seen = this.own.next;
    });
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Makes the next edit a step of its own. */
  separate(): void {
    this.lastEdit = -Infinity;
  }

  undo(): TextChange[] {
    return this.revert(this.undoStack, this.redoStack);
  }

  redo(): TextChange[] {
    return this.revert(this.redoStack, this.undoStack);
  }

  destroy(): void {
    this.stop();
  }

  private record(changes: readonly TextChange[]): void {
    const time = this.now();
    const last = this.undoStack.at(-1);
    // Text typed at the place starts there. If the text in front of it was deleted
    // instead, the place has moved to where that text began.
    const goesOn = changes[0]!.at === this.doc.resolve(this.lastPlace);
    if (last && last.to === this.seen && time - this.lastEdit < this.pause && goesOn) last.to = this.own.next;
    else this.undoStack.push({ from: this.seen, to: this.own.next });
    this.lastEdit = time;
    const end = changes.at(-1)!;
    this.lastPlace = this.doc.anchor(end.at + end.inserted.length, "after");
    this.redoStack.length = 0;
  }

  /** Takes steps from one stack until one has an effect, and puts its opposite on the other. */
  private revert(source: Step[], target: Step[]): TextChange[] {
    let made: readonly TextChange[] = [];
    const stop = this.doc.onChange((changes) => (made = changes));
    this.separate();
    while (made.length === 0 && source.length > 0) {
      const step = source.pop()!;
      const from = this.own.next;
      this.doc.transact(() => this.revertStep(step), "undo");
      if (this.own.next > from) target.push({ from, to: this.own.next });
    }
    stop();
    return [...made];
  }

  private revertStep({ from, to }: Step): void {
    for (let clock = to; clock > from; ) {
      const run = this.own.runs[this.own.indexOf(clock - 1)]!;
      const start = Math.max(run.clock, from);
      if (run instanceof Block) {
        for (const range of this.replacements.current({ log: this.own, from: start, to: clock }, this.own)) {
          for (const part of this.parts(range)) {
            if (!part.block.deleted) this.doc.deleteChars(range.log, part.from, part.to);
          }
        }
      } else {
        const a = run.target + (start - run.clock) * run.step;
        const b = run.target + (clock - 1 - run.clock) * run.step;
        const deleted = { log: run.targetLog, from: Math.min(a, b), to: Math.max(a, b) + 1 };
        for (const range of this.replacements.current(deleted, this.own)) {
          for (const part of this.parts(range)) if (part.block.deleted) this.typeAgain(range.log, part.from, part.to);
        }
      }
      clock = start;
    }
  }

  /** The blocks that make up a range, as they are before anything is changed. */
  private parts({ log, from, to }: Range): { block: Block; from: number; to: number }[] {
    const parts = [];
    for (let clock = from; clock < to; ) {
      const run = log.runs[log.indexOf(clock)]!;
      const end = Math.min(run.end, to);
      if (run instanceof Block) parts.push({ block: run, from: clock, to: end });
      clock = end;
    }
    return parts;
  }

  private typeAgain(log: ClientLog, from: number, to: number): void {
    // Looked up again, because the previous part may have split the block.
    const block = log.runs[log.indexOf(from)] as Block;
    const chars = [...block.text].slice(from - block.clock, to - block.clock);
    const copy = this.own.next;
    this.doc.insertBehind(block, to - 1 - block.clock, chars.join(""));
    this.replacements.add(log, from, to, copy);
  }
}

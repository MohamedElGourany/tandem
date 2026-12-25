/**
 * Earlier versions of a document. Two characters never change places, and
 * deleted ones are kept, so any past version is the current sequence without the
 * characters that were not there at the time. Nothing has to be replayed.
 */

import { Block, type ClientLog, type Doc } from "./doc.ts";
import { unitOffset } from "./wire.ts";

const NEVER = 0xffff_ffff;

export interface Version {
  /** The text around the most recent change. */
  before: string;
  /** The character that was just typed, or "" if one was deleted or nothing happened yet. */
  changed: string;
  after: string;
}

/**
 * A step is a character that appears or disappears. Deleting one that is already
 * gone is no step. This also means that the number of steps is at most twice the
 * number of characters, whatever numbers a hostile client has used.
 */
export class History {
  /** The number of steps. Version 0 is empty and version `length` is the present. */
  readonly length: number;
  /** All text, deleted or not. The arrays below have an entry for each UTF-16 unit of it. */
  private readonly text: string;
  private readonly born: Uint32Array;
  private readonly died: Uint32Array;
  /** The unit that each step added or removed. */
  private readonly touched: Uint32Array;

  constructor(doc: Doc) {
    let text = "";
    const offsets = new Map<Block, number>();
    for (const block of doc.order) {
      offsets.set(block, text.length);
      text += block.text;
    }
    this.text = text;
    this.born = new Uint32Array(text.length);
    this.died = new Uint32Array(text.length).fill(NEVER);
    this.touched = new Uint32Array(2 * text.length + 1);
    // Leads past characters that are gone already, so that each one is visited once.
    const alive = Uint32Array.from({ length: text.length + 1 }, (_, unit) => unit);

    let step = 0;
    for (const { log, start, end } of doc.journal) {
      for (const { run, from, to } of partsOf(log, start, end)) {
        if (run instanceof Block) {
          for (const unit of this.unitsOf(run, from, to, offsets)) {
            this.touched[++step] = unit;
            this.born.fill(step, unit, unit + this.widthAt(unit));
          }
          continue;
        }
        const ends = [run.target + (from - run.clock) * run.step, run.target + (to - 1 - run.clock) * run.step] as const;
        const units: number[] = [];
        for (const part of partsOf(run.targetLog, Math.min(...ends), Math.max(...ends) + 1)) {
          if (part.run instanceof Block) for (const unit of this.unitsAlive(part.run, part.from, part.to, offsets, alive)) units.push(unit);
        }
        if (run.step === -1) units.reverse();
        for (const unit of units) {
          this.touched[++step] = unit;
          this.died.fill(step, unit, unit + this.widthAt(unit));
        }
      }
    }
    this.length = step;
  }

  /** The text after the first `step` steps. */
  at(step: number): Version {
    if (step <= 0) return { before: "", changed: "", after: "" };
    const unit = this.touched[Math.min(step, this.length)]!;
    const width = this.widthAt(unit);
    return {
      before: this.collect(step, 0, unit),
      changed: this.collect(step, unit, unit + width),
      after: this.collect(step, unit + width, this.text.length),
    };
  }

  private widthAt(unit: number): number {
    return (this.text.charCodeAt(unit) & 0xfc00) === 0xd800 ? 2 : 1;
  }

  /** The first unit of each character of a block with a clock from `from` up to `to`. */
  private *unitsOf(block: Block, from: number, to: number, offsets: Map<Block, number>): Iterable<number> {
    let unit = offsets.get(block)! + unitOffset(block.text, block.len, from - block.clock);
    for (let clock = from; clock < to; clock++) {
      yield unit;
      unit += this.widthAt(unit);
    }
  }

  /** The same, but only for characters that are still there, which it marks as gone. */
  private *unitsAlive(block: Block, from: number, to: number, offsets: Map<Block, number>, alive: Uint32Array): Iterable<number> {
    const next = (start: number): number => {
      let unit = start;
      while (alive[unit] !== unit) unit = alive[unit] = alive[alive[unit]!]!;
      return unit;
    };
    const base = offsets.get(block)!;
    const end = base + unitOffset(block.text, block.len, to - block.clock);
    for (let unit = next(base + unitOffset(block.text, block.len, from - block.clock)); unit < end; unit = next(unit)) {
      yield unit;
      alive[unit] = unit + this.widthAt(unit);
    }
  }

  private collect(step: number, from: number, to: number): string {
    let result = "";
    let start = -1;
    for (let unit = from; unit < to; unit++) {
      const visible = this.born[unit]! <= step && step < this.died[unit]!;
      if (visible && start < 0) start = unit;
      else if (!visible && start >= 0) {
        result += this.text.slice(start, unit);
        start = -1;
      }
    }
    return start < 0 ? result : result + this.text.slice(start, to);
  }
}

interface Part {
  run: ClientLog["runs"][number];
  from: number;
  to: number;
}

/** The runs of a client between two clocks, each with the part that lies in between. */
function* partsOf(log: ClientLog, start: number, end: number): Iterable<Part> {
  for (let i = log.indexOf(start); i < log.runs.length && log.runs[i]!.clock < end; i++) {
    const run = log.runs[i]!;
    yield { run, from: Math.max(run.clock, start), to: Math.min(run.end, end) };
  }
}

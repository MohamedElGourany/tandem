/**
 * Earlier versions of a document. Two characters never change places, and
 * deleted ones are kept, so any past version is the current sequence without the
 * characters that were not there at the time. Nothing has to be replayed.
 */

import { Block, type ClientLog, type Doc } from "./doc.ts";

const NEVER = 0xffff_ffff;

export interface Version {
  /** The text around the most recent change. */
  before: string;
  /** The character that was just typed, or "" if one was deleted or nothing happened yet. */
  changed: string;
  after: string;
}

export class History {
  /** The number of steps. Version 0 is empty and version `length` is the present. */
  readonly length: number;
  /** All text, deleted or not. The arrays below have an entry for each UTF-16 unit of it. */
  private readonly text: string;
  private readonly born: Uint32Array;
  private readonly died: Uint32Array;
  /** The unit that each step inserted or deleted, or NEVER if someone else had deleted it already. */
  private readonly touched: Uint32Array;

  constructor(doc: Doc) {
    this.length = doc.operations;
    const steps = new Map<ClientLog, Uint32Array>();
    const deaths = new Map<ClientLog, Uint32Array>();
    for (const log of doc.logs.values()) {
      steps.set(log, new Uint32Array(log.next));
      deaths.set(log, new Uint32Array(log.next).fill(NEVER));
    }
    for (const { log, start, end, at } of doc.journal) {
      const own = steps.get(log)!;
      for (let clock = start; clock < end; clock++) own[clock] = at + clock - start + 1;
    }
    for (const log of doc.logs.values()) {
      const own = steps.get(log)!;
      for (const run of log.runs) {
        if (run instanceof Block) continue;
        const targets = deaths.get(run.targetLog)!;
        for (let i = 0; i < run.len; i++) {
          const target = run.target + i * run.step;
          targets[target] = Math.min(targets[target]!, own[run.clock + i]!);
        }
      }
    }

    let text = "";
    let units = 0;
    for (const block of doc.order) units += block.text.length;
    this.born = new Uint32Array(units);
    this.died = new Uint32Array(units);
    this.touched = new Uint32Array(this.length + 1).fill(NEVER);
    let unit = 0;
    for (const { log, clock, text: part } of doc.order) {
      text += part;
      let char = clock;
      for (let i = 0; i < part.length; i++, unit++) {
        const born = steps.get(log)![char]!;
        const died = deaths.get(log)![char]!;
        this.born[unit] = born;
        this.died[unit] = died;
        const isLowHalf = (part.charCodeAt(i) & 0xfc00) === 0xdc00;
        if (!isLowHalf) {
          this.touched[born] = unit;
          if (died !== NEVER) this.touched[died] = unit;
        }
        if ((part.charCodeAt(i) & 0xfc00) !== 0xd800) char++;
      }
    }
    this.text = text;
  }

  /** The text after the first `step` operations. */
  at(step: number): Version {
    const unit = this.touched[Math.max(0, Math.min(step, this.length))]!;
    if (unit === NEVER) return { before: this.collect(step, 0, this.text.length), changed: "", after: "" };
    const width = this.text.codePointAt(unit)! > 0xffff ? 2 : 1;
    return {
      before: this.collect(step, 0, unit),
      changed: this.collect(step, unit, unit + width),
      after: this.collect(step, unit + width, this.text.length),
    };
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

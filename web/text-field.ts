/**
 * Connects a <textarea> with a document. The text in the field and the text of the
 * document are the same at all times, except while an input method is composing.
 */

import type { Origin, TextChange } from "../crdt/index.ts";
import { diff, shift } from "./diff.ts";
import type { Session } from "./session.ts";

/** Rewriting the whole field is faster than this many single changes. */
const MANY_CHANGES = 30;
/**
 * On some phones a word counts as being composed until the next one is started.
 * Changes by others wait for it, but not longer than this.
 */
const COMPOSITION_TIMEOUT = 8000;

export interface TextFieldEvents {
  /** After the text has changed, with the changes in order. */
  onChange(changes: readonly TextChange[], origin: Origin): void;
  /** When undo or redo moved the cursor, so that it can be scrolled into view. */
  onJump(position: number): void;
}

export class TextField {
  private readonly area: HTMLTextAreaElement;
  private readonly session: Session;
  private readonly events: TextFieldEvents;
  /** The text of the field when it last matched the document. */
  private text: string;
  private reading = false;
  private composing = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly cleanUp = new AbortController();
  private readonly stopListening: () => void;

  constructor(area: HTMLTextAreaElement, session: Session, events: TextFieldEvents) {
    this.area = area;
    this.session = session;
    this.events = events;
    this.text = session.doc.toString();
    area.value = this.text;
    this.stopListening = session.doc.onChange((changes, origin) => {
      if (!this.reading) this.show(changes);
      this.events.onChange(changes, origin);
    });

    const options = { signal: this.cleanUp.signal };
    area.addEventListener("input", () => (this.composing ? this.waitForComposition() : this.read()), options);
    area.addEventListener("compositionstart", () => this.startComposition(), options);
    area.addEventListener("compositionend", () => this.endComposition(), options);
    area.addEventListener("blur", () => this.endComposition(), options);
    area.addEventListener("beforeinput", (event) => this.beforeInput(event), options);
    area.addEventListener("keydown", (event) => this.keyDown(event), options);
  }

  destroy(): void {
    this.endComposition();
    this.stopListening();
    this.cleanUp.abort();
  }

  undo(): void {
    this.jump(this.session.undo.undo());
  }

  redo(): void {
    this.jump(this.session.undo.redo());
  }

  /** Takes over whatever the browser has done to the field. */
  private read(): void {
    const change = diff(this.text, this.area.value, this.area.selectionEnd);
    if (!change) return;
    this.text = this.area.value;
    this.reading = true;
    this.session.doc.transact(() => {
      if (change.removed) this.session.doc.delete(change.at, change.removed);
      if (change.inserted) this.session.doc.insert(change.at, change.inserted);
    });
    this.reading = false;
    // What the document made of it can only differ in broken surrogates. If so, show that.
    if (!change.inserted.isWellFormed()) this.area.value = this.text = this.session.doc.toString();
  }

  /** Brings changes that did not come from the field into it, and keeps the selection. */
  private show(changes: readonly TextChange[]): void {
    const { area } = this;
    let { selectionStart: start, selectionEnd: end } = area;
    const { selectionDirection } = area;
    const collapsed = start === end;
    for (const change of changes) {
      // Text that others insert at the edge of a selection does not become part of it.
      start = shift(start, change, !collapsed);
      end = shift(end, change);
    }
    const { scrollTop } = area;
    if (changes.length > MANY_CHANGES) {
      area.value = this.session.doc.toString();
    } else {
      for (const { at, removed, inserted } of changes) area.setRangeText(inserted, at, at + removed, "preserve");
    }
    this.text = area.value;
    if (area.selectionStart !== start || area.selectionEnd !== end) {
      area.setSelectionRange(start, Math.max(start, end), selectionDirection);
    }
    area.scrollTop = scrollTop;
  }

  private jump(changes: readonly TextChange[]): void {
    const last = changes.at(-1);
    if (!last) return;
    const position = last.at + last.inserted.length;
    this.area.setSelectionRange(position, position);
    this.events.onJump(position);
  }

  // Input methods. Changing the field while one is composing would cancel it.

  private startComposition(): void {
    this.composing = true;
    this.session.pause();
    this.waitForComposition();
  }

  private waitForComposition(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.endComposition(), COMPOSITION_TIMEOUT);
  }

  private endComposition(): void {
    if (!this.composing) return;
    clearTimeout(this.timer);
    this.composing = false;
    this.read();
    this.session.resume();
  }

  // The undo of the browser knows nothing about changes by others and would revert the wrong text.

  private beforeInput(event: InputEvent): void {
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      event.preventDefault();
      if (event.inputType === "historyUndo") this.undo();
      else this.redo();
    } else if (/^(insertFrom|deleteBy|insertReplacement)/.test(event.inputType)) {
      this.session.undo.separate();
    }
  }

  private keyDown(event: KeyboardEvent): void {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    if (key === "z" && !event.shiftKey) this.undo();
    else if (key === "y" || (key === "z" && event.shiftKey)) this.redo();
    else return;
    event.preventDefault();
  }
}

/**
 * Draws the cursors and selections of others. A <textarea> cannot say where on the
 * screen a character is, so an invisible copy of the text with the same layout lies
 * behind it and is measured instead.
 */

import type { TextChange } from "../crdt/index.ts";

export interface RemoteCursor {
  peer: number;
  name: string;
  color: number;
  anchor: number;
  head: number;
  /** Changes when the person moves, but not when others move the text around them. */
  place: string;
}

/** How long a name stays visible after its cursor has moved. */
const NAME_TIME = 3000;
/** Keeps the last line, which may be empty, from collapsing. */
const END = "\u200b";

interface Caret {
  element: HTMLElement;
  place: string;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class Overlay {
  private readonly area: HTMLTextAreaElement;
  private readonly mirror: HTMLElement;
  private readonly layer: HTMLElement;
  private readonly text = document.createTextNode(END);
  private readonly carets = new Map<number, Caret>();
  private cursors: readonly RemoteCursor[] = [];
  private readonly resizes = new ResizeObserver(() => this.layout());
  private readonly cleanUp = new AbortController();

  constructor(area: HTMLTextAreaElement, mirror: HTMLElement, layer: HTMLElement) {
    this.area = area;
    this.mirror = mirror;
    this.layer = layer;
    mirror.replaceChildren(this.text);
    this.text.insertData(0, area.value);
    area.addEventListener("scroll", () => this.scroll(), { signal: this.cleanUp.signal });
    this.resizes.observe(area);
    document.fonts.addEventListener("loadingdone", () => this.layout(), { signal: this.cleanUp.signal });
    this.layout();
  }

  destroy(): void {
    this.cleanUp.abort();
    this.resizes.disconnect();
    this.draw([]);
    this.mirror.replaceChildren();
  }

  /**
   * Must be told about every change of the text in the field. With `keepView`, what
   * the person is looking at stays where it is when others write further up.
   */
  change(changes: readonly TextChange[], keepView: boolean): void {
    const { scrollTop } = this.area;
    const keep = keepView && scrollTop > 0;
    const height = keep ? this.mirror.offsetHeight : 0;
    for (const { at, removed, inserted } of changes) this.text.replaceData(at, removed, inserted);
    const first = changes[0];
    if (keep && first && this.measure(Math.min(first.at, this.text.length - 1)).top < scrollTop) {
      this.area.scrollTop = scrollTop + this.mirror.offsetHeight - height;
    }
  }

  draw(cursors: readonly RemoteCursor[]): void {
    this.cursors = cursors;
    const present = new Set(cursors.map(({ peer }) => peer));
    for (const [peer, caret] of this.carets) {
      if (present.has(peer)) continue;
      clearTimeout(caret.timer);
      caret.element.remove();
      this.carets.delete(peer);
    }
    const ranges = new Map<number, Range[]>();
    for (const cursor of cursors) {
      this.put(cursor);
      if (cursor.anchor === cursor.head) continue;
      const range = document.createRange();
      range.setStart(this.text, Math.min(cursor.anchor, cursor.head));
      range.setEnd(this.text, Math.max(cursor.anchor, cursor.head));
      ranges.set(cursor.color, [...(ranges.get(cursor.color) ?? []), range]);
    }
    if (!("highlights" in CSS)) return; // older browsers show the cursors only
    for (let color = 0; color < 8; color++) {
      const own = ranges.get(color);
      if (own) CSS.highlights.set(`person-${color}`, new Highlight(...own));
      else CSS.highlights.delete(`person-${color}`);
    }
  }

  /** Scrolls the field so that a position is comfortably in view. */
  reveal(position: number): void {
    const { top, height } = this.measure(position);
    const { scrollTop, clientHeight } = this.area;
    if (top < scrollTop + height || top + 2 * height > scrollTop + clientHeight) {
      this.area.scrollTop = top - clientHeight / 3;
    }
  }

  private measure(position: number): { left: number; top: number; height: number } {
    const range = document.createRange();
    range.setStart(this.text, position);
    range.collapse(true);
    // At the start of a wrapped line there are two rectangles. The second is where the text goes on.
    const rect = [...range.getClientRects()].at(-1) ?? this.mirror.getBoundingClientRect();
    const origin = this.mirror.getBoundingClientRect();
    return { left: rect.left - origin.left, top: rect.top - origin.top, height: rect.height };
  }

  private put({ peer, name, color, head, place }: RemoteCursor): void {
    let caret = this.carets.get(peer);
    if (!caret) {
      const element = document.createElement("div");
      element.append(document.createElement("span"));
      this.layer.append(element);
      caret = { element, place: "", timer: undefined };
      this.carets.set(peer, caret);
    }
    const { element } = caret;
    const { left, top, height } = this.measure(head);
    element.className = `caret person-${color}`;
    element.firstElementChild!.textContent = name;
    element.style.transform = `translate(${left}px, ${top}px)`;
    element.style.height = `${height}px`;
    // Names near the right edge would be cut off, and those on the first line covered.
    element.classList.toggle("to-left", left > this.area.clientWidth * 0.7);
    element.classList.toggle("below", top < height);
    if (caret.place !== place) {
      caret.place = place;
      clearTimeout(caret.timer);
      caret.timer = setTimeout(() => {
        element.classList.add("quiet");
        caret.timer = undefined;
      }, NAME_TIME);
    } else if (!caret.timer) {
      element.classList.add("quiet");
    }
  }

  private layout(): void {
    // clientWidth is rounded, and even half a pixel can break a line elsewhere.
    const scrollbar = this.area.offsetWidth - this.area.clientWidth;
    this.mirror.style.width = `${this.area.getBoundingClientRect().width - scrollbar}px`;
    this.scroll();
    this.draw(this.cursors);
  }

  private scroll(): void {
    const offset = `translateY(${-this.area.scrollTop}px)`;
    this.mirror.style.transform = offset;
    this.layer.style.transform = offset;
  }
}

import { History, type Doc } from "../crdt/index.ts";
import { element } from "./elements.ts";

/** Playing takes this long at most, and never shows more than one step per frame for short texts. */
const MAX_PLAY_TIME = 20_000;
const STEPS_PER_SECOND = 40;

const count = (n: number): string => n.toLocaleString("en");

/** Shows how the text came about, one typed or deleted character at a time. */
export class HistoryView {
  private readonly section = element("history");
  private readonly version = element("version");
  private readonly slider = element<HTMLInputElement>("step");
  private readonly label = element("step-label");
  private readonly play = element("play");
  private readonly mark = document.createElement("mark");
  private readonly cleanUp = new AbortController();
  private readonly onRestore: (text: string) => void;
  private readonly onClose: () => void;
  private history: History | null = null;
  private frame = 0;

  constructor(onRestore: (text: string) => void, onClose: () => void) {
    this.onRestore = onRestore;
    this.onClose = onClose;
    const options = { signal: this.cleanUp.signal };
    this.slider.addEventListener("input", () => {
      this.pause();
      this.show();
    }, options);
    this.play.addEventListener("click", () => (this.frame ? this.pause() : this.start()), options);
    element("restore").addEventListener("click", () => this.restore(), options);
    element("close-history").addEventListener("click", () => this.close(), options);
    this.section.addEventListener("keydown", (event) => event.key === "Escape" && this.close(), options);
  }

  get isOpen(): boolean {
    return this.history !== null;
  }

  open(doc: Doc): void {
    this.history = new History(doc);
    this.slider.max = String(this.history.length);
    this.slider.value = this.slider.max;
    this.section.hidden = false;
    this.show();
    this.slider.focus();
  }

  close(): void {
    if (!this.history) return;
    this.pause();
    this.history = null;
    this.version.replaceChildren();
    this.section.hidden = true;
    this.onClose();
  }

  destroy(): void {
    this.close();
    this.cleanUp.abort();
  }

  private show(): void {
    const step = Number(this.slider.value);
    const { before, changed, after } = this.history!.at(step);
    this.mark.textContent = changed;
    this.version.replaceChildren(before, this.mark, after);
    this.mark.scrollIntoView({ block: "nearest" });
    const text = `Change ${count(step)} of ${count(this.history!.length)}`;
    this.label.textContent = text;
    this.slider.setAttribute("aria-valuetext", text);
  }

  private start(): void {
    const { length } = this.history!;
    const from = Number(this.slider.value) >= length ? 0 : Number(this.slider.value);
    const perSecond = Math.max(STEPS_PER_SECOND, (length * 1000) / MAX_PLAY_TIME);
    const started = performance.now();
    this.play.textContent = "Pause";
    const next = (now: number): void => {
      const step = Math.min(length, from + Math.max(0, Math.floor(((now - started) / 1000) * perSecond)));
      this.slider.value = String(step);
      this.show();
      if (step === length) this.pause();
      else this.frame = requestAnimationFrame(next);
    };
    this.frame = requestAnimationFrame(next);
  }

  private pause(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.play.textContent = "Play";
  }

  private restore(): void {
    const { before, changed, after } = this.history!.at(Number(this.slider.value));
    this.close();
    this.onRestore(before + changed + after);
  }
}

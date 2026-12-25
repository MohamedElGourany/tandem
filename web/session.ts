/**
 * An open document: the text with undo, its copy in the browser, and the
 * connections to the server and to other tabs.
 */

import { Doc, encodeUpdate, UndoManager } from "../crdt/index.ts";
import type { Store } from "./store.ts";
import { SyncClient, type SyncOptions } from "./sync.ts";

/** Loading many small updates is slow, so from this number on they are joined. */
const COMPACT_AT = 100;
const TITLE_LENGTH = 80;
/** The list of documents is only brought up to date this often while someone types. */
const REMEMBER_EVERY = 3000;

export interface SessionOptions extends Pick<SyncOptions, "url" | "id" | "onStatus" | "onPresence"> {
  /** null if this browser refuses to store anything. */
  store: Store | null;
  /** Called whenever storing in the browser stops or starts to work. */
  onStored?: (works: boolean) => void;
  /** Called with the first line of the text, now and then when it may have changed. */
  onTitle?: (title: string) => void;
}

export class Session {
  readonly id: string;
  readonly doc: Doc;
  readonly undo: UndoManager;
  readonly sync: SyncClient;
  private readonly store: Store | null;
  private readonly onStored: (works: boolean) => void;
  private readonly onTitle: (title: string) => void;
  private readonly channel: BroadcastChannel;
  /** The number of operations that are in the store. */
  private stored: number;
  private writing: Promise<void> | null = null;
  /** Whether changes are being stored in this browser. */
  works: boolean;
  private remembered = 0;
  /** While paused, updates from other tabs wait here. */
  private held: Uint8Array[] | null = null;

  /** Loads what this browser has and then connects. */
  static async open(options: SessionOptions): Promise<Session> {
    const { store, id } = options;
    // Listen first and load second. Tabs store an update before they announce it,
    // so each one is either loaded or heard about.
    const channel = new BroadcastChannel(`tandem-${id}`);
    const early: Uint8Array[] = [];
    channel.onmessage = ({ data }) => early.push(data as Uint8Array);

    let doc = new Doc();
    try {
      const { updates, last } = (await store?.load(id)) ?? { updates: [], last: null };
      for (const update of updates) doc.apply(update);
      if (store && last !== null && updates.length >= COMPACT_AT && !doc.incomplete) {
        await store.compact(id, last, doc.encode());
      }
    } catch (error) {
      // Damaged storage must not keep the document from opening. Leave it as it is,
      // and get the text from the server.
      console.error(error);
      doc = new Doc();
      options = { ...options, store: null };
    }
    const session = new Session(options, doc, channel);
    for (const update of early) session.applyFromTab(update);
    return session;
  }

  private constructor(options: SessionOptions, doc: Doc, channel: BroadcastChannel) {
    this.id = options.id;
    this.doc = doc;
    this.store = options.store;
    this.onStored = options.onStored ?? (() => {});
    this.onTitle = options.onTitle ?? (() => {});
    this.works = options.store !== null;
    this.stored = doc.operations;
    this.undo = new UndoManager(doc);
    this.channel = channel;
    channel.onmessage = ({ data }) => this.applyFromTab(data as Uint8Array);
    doc.onChange(() => void this.write());
    this.sync = new SyncClient({ ...options, doc });
    void this.remember();
  }

  /** The first line that is not empty. */
  get title(): string {
    const [line = ""] = this.doc.toString().trimStart().split("\n", 1);
    return [...line.trim()].slice(0, TITLE_LENGTH).join("");
  }

  /** Holds back changes by others, because the text field must not change right now. */
  pause(): void {
    this.held ??= [];
    this.sync.pause();
  }

  resume(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const update of held) this.applyFromTab(update);
    this.sync.resume();
  }

  /** Resolves when everything typed so far is in the store. */
  async write(): Promise<void> {
    // One write at a time. Whatever is typed meanwhile goes into the next one.
    this.writing ??= this.writeAll().finally(() => (this.writing = null));
    return this.writing;
  }

  private async writeAll(): Promise<void> {
    await Promise.resolve(); // so that all edits of one event are written together
    while (this.stored < this.doc.operations) {
      const until = this.doc.operations;
      const update = encodeUpdate(this.doc.missing(new Map(), this.stored));
      try {
        await this.store?.append(this.id, update);
      } catch (error) {
        // The next change tries again, with everything that is not stored yet.
        console.error(error);
        this.report(false);
        return;
      }
      this.report(this.store !== null);
      this.stored = until;
      this.channel.postMessage(update);
    }
    if (Date.now() - this.remembered > REMEMBER_EVERY) await this.remember();
  }

  private report(works: boolean): void {
    if (works === this.works) return;
    this.works = works;
    this.onStored(works);
  }

  private applyFromTab(update: Uint8Array): void {
    if (this.held) {
      this.held.push(update);
      return;
    }
    const upToDate = this.stored === this.doc.operations;
    this.doc.apply(update);
    // The other tab has stored this already.
    if (upToDate) this.stored = this.doc.operations;
  }

  /** Puts the document on the list of those that were open here. */
  async remember(): Promise<void> {
    const { id, title } = this;
    this.remembered = Date.now();
    this.onTitle(title);
    if (this.doc.length === 0) return;
    await this.store?.remember({ id, title, opened: this.remembered }).catch(console.error);
  }

  async close(): Promise<void> {
    await this.write();
    await this.remember();
    this.sync.destroy();
    this.undo.destroy();
    this.channel.close();
  }
}

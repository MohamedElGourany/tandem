/** The page of one document: connects the text field, the people, the status and the buttons. */

import type { Doc } from "../crdt/index.ts";
import { diff } from "./diff.ts";
import { element } from "./elements.ts";
import { HistoryView } from "./history-view.ts";
import { Overlay, type RemoteCursor } from "./overlay.ts";
import { cleanName, COLORS, decodePresence, encodePresence, type Presence } from "./presence.ts";
import { Session } from "./session.ts";
import type { Store } from "./store.ts";
import type { SyncStatus } from "./sync.ts";
import { TextField } from "./text-field.ts";

/** "Saving" is only worth mentioning if it takes longer than this. */
const SAVING_DELAY = 600;
const NOTICE_TIME = 6000;

interface Me {
  name: string;
  color: number;
}

/** The name and color of this person, the same for all documents. */
function loadMe(): Me {
  const random = Math.floor(Math.random() * 90) + 10;
  try {
    const color = Number(localStorage.getItem("color") ?? NaN);
    const me = {
      name: cleanName(localStorage.getItem("name") ?? "") || `Guest ${random}`,
      color: Number.isInteger(color) && color >= 0 && color < COLORS ? color : random % COLORS,
    };
    saveMe(me);
    return me;
  } catch {
    return { name: `Guest ${random}`, color: random % COLORS }; // storage is turned off
  }
}

function saveMe({ name, color }: Me): void {
  try {
    localStorage.setItem("name", name);
    localStorage.setItem("color", String(color));
  } catch {
    // Then it lasts until the page is closed.
  }
}

export class EditorView {
  private readonly root = element("editor");
  private readonly area = element<HTMLTextAreaElement>("text");
  private readonly session: Session;
  private readonly field: TextField;
  private readonly overlay: Overlay;
  private readonly history: HistoryView;
  private readonly me = loadMe();
  private readonly people = new Map<number, Presence>();
  private readonly cleanUp = new AbortController();
  private status: SyncStatus = { connection: "connecting", saved: false, full: false };
  private storageWorks: boolean;
  private drawing = 0;
  private savingTimer: ReturnType<typeof setTimeout> | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  static async open(id: string, store: Store | null): Promise<EditorView> {
    let view: EditorView | undefined;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const session = await Session.open({
      id,
      store,
      url: `${scheme}://${location.host}/sync`,
      onStatus: (status) => view?.showStatus(status),
      onPresence: (peer, body) => view?.meet(peer, body && decodePresence(body)),
      onStored: (works) => view?.showStorage(works),
      onTitle: (title) => (document.title = `${title || "New document"} – Tandem`),
    });
    view = new EditorView(session);
    return view;
  }

  private constructor(session: Session) {
    this.session = session;
    this.storageWorks = session.works;
    this.field = new TextField(this.area, session, {
      onChange: (changes, origin) => {
        this.overlay.change(changes, origin === "remote");
        this.scheduleDraw();
      },
      onJump: (position) => this.overlay.reveal(position),
    });
    this.overlay = new Overlay(this.area, element("mirror"), element("carets"));
    this.history = new HistoryView(
      (text) => this.restore(text),
      () => this.closeHistory(),
    );
    this.area.disabled = false;
    this.connectControls();
    this.showColors();
    this.showPeople();
    this.showStatus(session.sync.status);
    this.scheduleDraw();
    this.tellOthers();
  }

  async close(): Promise<void> {
    clearTimeout(this.savingTimer);
    clearTimeout(this.noticeTimer);
    cancelAnimationFrame(this.drawing);
    this.cleanUp.abort();
    this.history.destroy();
    this.field.destroy();
    this.overlay.destroy();
    element("people").hidePopover();
    this.area.value = "";
    this.area.disabled = true;
    await this.session.close();
  }

  focus(): void {
    this.area.focus();
  }

  private connectControls(): void {
    const options = { signal: this.cleanUp.signal };
    const { sync } = this.session;
    const onClick = (id: string, run: () => void): void => element(id).addEventListener("click", run, options);
    onClick("undo", () => this.field.undo());
    onClick("redo", () => this.field.redo());
    onClick("copy", () => void this.copyLink());
    onClick("show-history", () => this.openHistory());
    document.addEventListener("selectionchange", () => this.tellOthers(), options);
    for (const event of ["focus", "blur"]) this.area.addEventListener(event, () => this.tellOthers(), options);

    window.addEventListener("offline", () => sync.disconnect(), options);
    window.addEventListener("online", () => sync.reconnect(), options);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) void this.session.remember();
        else sync.reconnect();
      },
      options,
    );

    const name = element<HTMLInputElement>("name");
    name.value = this.me.name;
    name.addEventListener(
      "input",
      () => {
        this.me.name = cleanName(name.value) || "Someone";
        saveMe(this.me);
        this.tellOthers();
      },
      options,
    );
  }

  // Other people

  private meet(peer: number, presence: Presence | null): void {
    const known = this.people.get(peer);
    if (presence) this.people.set(peer, presence);
    else this.people.delete(peer);
    if (known?.name !== presence?.name || known?.color !== presence?.color) this.showPeople();
    if (!known && presence) this.announce(`${presence.name} is here`);
    if (known && !presence && this.status.connection === "online") this.announce(`${known.name} has left`);
    this.scheduleDraw();
  }

  private tellOthers(): void {
    const { doc } = this.session;
    let selection: Presence["selection"] = null;
    if (document.activeElement === this.area && doc.length === this.area.textLength) {
      const { selectionStart: start, selectionEnd: end, selectionDirection } = this.area;
      // Each end holds on to the text inside the selection.
      const first = doc.anchor(start, start === end ? "after" : "before");
      const last = doc.anchor(end, "after");
      selection = selectionDirection === "backward" ? { anchor: last, head: first } : { anchor: first, head: last };
    }
    this.session.sync.setPresence(encodePresence({ ...this.me, selection }));
  }

  /** Drawing measures the text, so it is done once per frame at most. */
  private scheduleDraw(): void {
    if (this.drawing) return;
    this.drawing = requestAnimationFrame(() => {
      this.drawing = 0;
      element<HTMLButtonElement>("undo").disabled = !this.session.undo.canUndo;
      element<HTMLButtonElement>("redo").disabled = !this.session.undo.canRedo;
      const cursors: RemoteCursor[] = [];
      for (const [peer, { name, color, selection }] of this.people) {
        const anchor = selection && this.session.doc.resolve(selection.anchor);
        const head = selection && this.session.doc.resolve(selection.head);
        if (anchor == null || head == null) continue;
        cursors.push({ peer, name, color, anchor, head, place: JSON.stringify(selection!.head) });
      }
      this.overlay.draw(cursors);
    });
  }

  private showPeople(): void {
    const others = [...this.people.values()];
    const [first] = others;
    let text = "Just you";
    if (first) text = others.length === 1 ? `You and ${first.name}` : `${others.length + 1} people`;
    element("show-people").textContent = text;
    element("others-title").hidden = others.length === 0;
    element("others").replaceChildren(
      ...others.map(({ name, color }) => {
        const item = document.createElement("li");
        item.className = `person-${color}`;
        item.textContent = name;
        return item;
      }),
    );
  }

  private showColors(): void {
    const names = ["Blue", "Orange", "Green", "Violet", "Crimson", "Teal", "Brown", "Slate"];
    const legend = element("colors").firstElementChild!;
    const choices = names.map((name, color) => {
      const label = document.createElement("label");
      label.className = `person-${color}`;
      label.title = name;
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "color";
      input.checked = color === this.me.color;
      input.setAttribute("aria-label", name);
      input.addEventListener("change", () => {
        this.me.color = color;
        saveMe(this.me);
        this.tellOthers();
      });
      label.append(input);
      return label;
    });
    element("colors").replaceChildren(legend, ...choices);
  }

  // Status

  private showStatus(status: SyncStatus): void {
    const wasConnected = this.status.connection === "online";
    const isConnected = status.connection === "online";
    this.status = status;
    this.root.dataset.connection = status.connection;
    clearTimeout(this.savingTimer);
    const text = this.statusText();
    if (text === "Saving…") this.savingTimer = setTimeout(() => (element("status").textContent = text), SAVING_DELAY);
    else element("status").textContent = text;
    // Read out when the connection comes or goes, but not at every key press.
    if (wasConnected !== isConnected && status.connection !== "connecting") {
      this.announce(isConnected ? "Connected" : text);
    }
    if (status.full && isConnected) this.notice("This document is full. The server stores no more changes to it.");
  }

  private statusText(): string {
    const { connection, saved, full } = this.status;
    const kept = this.storageWorks ? "Changes are kept on this device." : "Keep this page open, or your changes are lost.";
    switch (connection) {
      case "connecting":
        return "Connecting…";
      case "offline":
        return `Offline. ${kept}`;
      case "outdated":
        return `Reload the page to connect again. ${kept}`;
      case "crowded":
        return `Too many people are here. ${kept}`;
      case "online":
        if (full) return `The document is full. ${kept}`;
        return saved ? "Saved" : "Saving…";
    }
  }

  private showStorage(works: boolean): void {
    this.storageWorks = works;
    this.showStatus(this.status);
    if (!works) this.notice("This browser cannot keep a copy of the text. It is only safe once it says “Saved”.");
  }

  private notice(text: string): void {
    const notice = element("notice");
    notice.textContent = text;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => (notice.textContent = ""), NOTICE_TIME);
  }

  private announce(text: string): void {
    element("announcer").textContent = text;
  }

  private async copyLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href);
      this.notice("Link copied. Everyone who has it can read and change this document.");
    } catch {
      this.notice("The link could not be copied. You can copy it from the address bar.");
    }
  }

  // History

  private openHistory(): void {
    if (this.history.isOpen) return;
    this.root.dataset.mode = "history";
    this.history.open(this.session.doc);
  }

  private closeHistory(): void {
    delete this.root.dataset.mode;
    element("show-history").focus();
  }

  /** An ordinary edit, so it reaches the others and can be undone. */
  private restore(text: string): void {
    const { doc, undo }: { doc: Doc; undo: Session["undo"] } = this.session;
    const change = diff(doc.toString(), text);
    if (!change) return;
    undo.separate();
    doc.transact(() => {
      doc.delete(change.at, change.removed);
      doc.insert(change.at, change.inserted);
    });
    undo.separate();
    this.notice("The earlier version is back. Undo returns to the text from before.");
  }
}

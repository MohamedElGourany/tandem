/**
 * Keeps a document in step with the server, as described in spec/PROTOCOL.md.
 * It can be cut off at any moment. After every reconnect both sides compare what
 * they have, so nothing here needs to remember what was under way.
 */

import { decodeState, decodeUpdate, encodeState, type Doc, type StateVector } from "../crdt/index.ts";

export type Connection =
  /** Nothing is wrong yet, but there is no answer from the server so far. */
  | "connecting"
  | "online"
  | "offline"
  /** The server speaks a newer protocol. Only reloading helps. */
  | "outdated"
  /** Too many people are here. It keeps trying. */
  | "crowded";

export interface SyncStatus {
  connection: Connection;
  /** The server has everything that is in this copy. */
  saved: boolean;
  /** The server stores no more changes to this document. */
  full: boolean;
}

export interface SyncOptions {
  url: string;
  id: string;
  doc: Doc;
  onStatus?: (status: SyncStatus) => void;
  onPresence?: (peer: number, body: Uint8Array | null) => void;
}

const HELLO = [1, 1] as const;
const [UPDATE, PRESENCE] = [2, 3] as const;
const [WELCOME, SAVED, FULL] = [1, 4, 5] as const;

/** Below the limit of the server, which is 1 MiB. */
const MAX_UPDATE = 900_000;
/** Key presses within this time travel together. */
const SEND_DELAY = 40;
/** If the server has not confirmed an update by then, the connection is dead. */
const ANSWER_TIMEOUT = 10_000;
const MAX_RETRY_DELAY = 30_000;

export class SyncClient {
  private readonly options: SyncOptions;
  private readonly doc: Doc;
  private socket: WebSocket | null = null;
  status: Readonly<SyncStatus> = { connection: "connecting", saved: false, full: false };
  /** What the server has or is about to get, once it has said welcome. */
  private known: StateVector | null = null;
  /** The number of our operations that `known` accounts for. */
  private sent = 0;
  private unconfirmed = 0;
  /** Failed attempts in a row. A connection that breaks right after the welcome is a failure too. */
  private attempts = 0;
  private connectedAt = Infinity;
  private presence: Uint8Array<ArrayBuffer> | null = null;
  private readonly peers = new Set<number>();
  private readonly timers = new Map<"send" | "retry" | "answer" | "presence", ReturnType<typeof setTimeout>>();
  private readonly stopListening: () => void;
  private closed = false;
  /** While paused, updates wait here. */
  private held: Uint8Array[] | null = null;

  constructor(options: SyncOptions) {
    this.options = options;
    this.doc = options.doc;
    this.stopListening = this.doc.onChange((_, origin) => {
      if (origin !== "remote") this.update({ saved: false });
      this.schedulePush();
    });
    this.connect();
  }

  /** Tries again at once, for when the network is back. */
  reconnect(): void {
    if (this.closed || this.socket || this.status.connection === "outdated") return;
    this.attempts = 0;
    this.connect();
  }

  /** Ends a connection that is known to be dead. */
  disconnect(): void {
    this.drop("offline");
  }

  /** Holds back changes by others, because the text field must not change right now. */
  pause(): void {
    this.held ??= [];
  }

  resume(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const update of held) this.receive(update);
  }

  setPresence(body: Uint8Array<ArrayBuffer>): void {
    this.presence = body;
    if (this.known) this.schedule("presence", 50, () => this.sendPresence());
  }

  destroy(): void {
    this.closed = true;
    this.stopListening();
    this.push(); // whatever was typed in the last moment
    this.drop("offline");
    this.cancel("retry");
  }

  private connect(): void {
    this.cancel("retry");
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.options.url);
    } catch {
      this.drop("offline");
      return;
    }
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    // Some networks swallow the attempt without ever refusing it.
    this.schedule("answer", ANSWER_TIMEOUT, () => this.drop("offline"));
    socket.onopen = () => {
      this.send(HELLO, new TextEncoder().encode(this.options.id), encodeState(this.doc.state()));
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      try {
        this.handle(new Uint8Array(data as ArrayBuffer));
      } catch (error) {
        console.error(error);
        this.drop("offline");
      }
    };
    socket.onclose = ({ code }) => {
      if (this.socket !== socket) return;
      this.drop(code === 4426 ? "outdated" : code === 4429 ? "crowded" : "offline");
    };
  }

  /** Forgets the connection and, unless that is pointless, plans the next one. */
  private drop(connection: Connection): void {
    const { socket } = this;
    this.socket = null;
    this.known = null;
    this.unconfirmed = 0;
    if (Date.now() - this.connectedAt > ANSWER_TIMEOUT) this.attempts = 0;
    this.connectedAt = Infinity;
    // What was held back comes again after the next hello.
    if (this.held) this.held = [];
    for (const timer of ["send", "answer", "presence"] as const) this.cancel(timer);
    socket?.close();
    for (const peer of this.peers) this.options.onPresence?.(peer, null);
    this.peers.clear();
    this.update({ connection, saved: false });
    if (this.closed || connection === "outdated") return;
    // Everyone is cut off at the same time when a server restarts, so spread the retries.
    const delay = Math.min(500 * 2 ** this.attempts++, MAX_RETRY_DELAY) * (0.5 + Math.random() / 2);
    this.schedule("retry", delay, () => this.connect());
  }

  private handle(message: Uint8Array): void {
    const body = message.subarray(1);
    switch (message[0]) {
      case WELCOME:
        this.cancel("answer");
        this.connectedAt = Date.now();
        this.known = decodeState(body);
        this.sent = 0;
        this.update({ connection: "online" });
        this.push();
        this.sendPresence();
        break;
      case UPDATE:
        if (this.held) this.held.push(body);
        else this.receive(body);
        break;
      case PRESENCE:
        this.receivePresence(body);
        break;
      case SAVED:
        this.confirm();
        break;
      case FULL:
        this.confirm();
        this.update({ full: true, saved: false });
        break;
      default:
        throw new Error(`unknown message ${message[0]}`);
    }
  }

  private receive(update: Uint8Array): void {
    const ops = decodeUpdate(update);
    // The server has these, so they do not need to go back to it.
    if (this.known) for (const { client, clock, len } of ops) this.know(client, clock + len);
    this.doc.applyOps(ops);
  }

  private know(client: number, clock: number): void {
    if ((this.known!.get(client) ?? 0) < clock) this.known!.set(client, clock);
  }

  private receivePresence(body: Uint8Array): void {
    let peer = 0;
    let at = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = body[at++] ?? 0;
      peer += (byte & 127) * scale;
      if (byte < 128) break;
    }
    const left = at >= body.length;
    if (left) this.peers.delete(peer);
    else this.peers.add(peer);
    this.options.onPresence?.(peer, left ? null : body.subarray(at));
  }

  private schedulePush(): void {
    if (this.timers.has("send") || !this.known || this.status.full) return;
    this.schedule("send", SEND_DELAY, () => this.push());
  }

  /** Sends everything the server lacks. */
  private push(): void {
    if (!this.known || this.status.full) return;
    const updates = this.doc.encodeSplit(this.known, MAX_UPDATE, this.sent);
    this.sent = this.doc.operations;
    if (updates.length === 0) return this.update({ saved: this.unconfirmed === 0 });
    this.known = this.doc.state();
    for (const update of updates) this.send([UPDATE], update);
    if (this.unconfirmed === 0) this.expectAnswer();
    this.unconfirmed += updates.length;
    this.update({ saved: false });
  }

  private confirm(): void {
    this.unconfirmed--;
    this.cancel("answer");
    if (this.unconfirmed > 0) this.expectAnswer();
    else this.update({ saved: !this.timers.has("send") && !this.status.full });
  }

  private expectAnswer(): void {
    this.schedule("answer", ANSWER_TIMEOUT, () => this.drop("offline"));
  }

  private sendPresence(): void {
    if (this.known && this.presence) this.send([PRESENCE], this.presence);
  }

  private send(head: readonly number[], ...parts: Uint8Array[]): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const message = new Uint8Array(parts.reduce((size, part) => size + part.length, head.length));
    message.set(head);
    let at = head.length;
    for (const part of parts) {
      message.set(part, at);
      at += part.length;
    }
    this.socket.send(message);
  }

  private update(change: Partial<SyncStatus>): void {
    const next = { ...this.status, ...change };
    const { connection, saved, full } = this.status;
    if (next.connection === connection && next.saved === saved && next.full === full) return;
    this.status = next;
    this.options.onStatus?.(next);
  }

  private schedule(name: "send" | "retry" | "answer" | "presence", delay: number, run: () => void): void {
    if (name === "presence" && this.timers.has(name)) return;
    this.cancel(name);
    this.timers.set(
      name,
      setTimeout(() => {
        this.timers.delete(name);
        run();
      }, delay),
    );
  }

  private cancel(name: "send" | "retry" | "answer" | "presence"): void {
    clearTimeout(this.timers.get(name));
    this.timers.delete(name);
  }
}

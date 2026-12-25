import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Doc, decodeState, encodeState } from "../crdt/index.ts";
import { SyncClient, type SyncStatus } from "../web/sync.ts";

const ID = "0123456789abcdefghjkmnpqrs";

/** A stand-in for the server and the network that keeps the document in memory. */
class Network {
  readonly doc = new Doc();
  sockets: FakeSocket[] = [];
  reachable = true;
  /** Set to lose messages in both directions without closing the connection. */
  silent = false;
  full = false;
  attempts = 0;
  received = 0;
}

let network: Network;

class FakeSocket {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "";
  onopen?: () => void;
  onmessage?: (event: { data: ArrayBuffer }) => void;
  onclose?: (event: { code: number }) => void;

  constructor() {
    network.attempts++;
    setTimeout(() => {
      if (!network.reachable) return this.end(1006);
      this.readyState = FakeSocket.OPEN;
      network.sockets.push(this);
      this.onopen?.();
    }, 5);
  }

  end(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    network.sockets = network.sockets.filter((socket) => socket !== this);
    this.onclose?.({ code });
  }

  close(): void {
    this.end(1000);
  }

  private answer(tag: number, body: Uint8Array = new Uint8Array()): void {
    const data = Uint8Array.from([tag, ...body]).buffer;
    setTimeout(() => {
      if (this.readyState === FakeSocket.OPEN && !network.silent) this.onmessage?.({ data });
    }, 5);
  }

  send(message: Uint8Array): void {
    if (network.silent) return;
    const [tag] = message;
    if (tag === 1) {
      expect(new TextDecoder().decode(message.subarray(2, 28))).toBe(ID);
      this.answer(1, encodeState(network.doc.state()));
      this.answer(2, network.doc.encode(decodeState(message.subarray(28))));
    } else if (tag === 2) {
      network.received++;
      if (network.full) return this.answer(5);
      network.doc.apply(message.subarray(1));
      expect(network.doc.incomplete).toBe(false);
      this.answer(4, encodeState(network.doc.state()));
      for (const other of network.sockets) if (other !== this) other.answer(2, message.subarray(1));
    } else if (tag === 3) {
      for (const other of network.sockets) if (other !== this) other.answer(3, Uint8Array.from([7, ...message.subarray(1)]));
    }
  }
}

interface Person {
  doc: Doc;
  sync: SyncClient;
  status: SyncStatus;
  peers: Map<number, string>;
}

const people: Person[] = [];

function person(text = ""): Person {
  const doc = new Doc();
  if (text) doc.insert(0, text);
  const someone = { doc, peers: new Map(), status: {} } as unknown as Person;
  someone.sync = new SyncClient({
    url: "ws://test/sync",
    id: ID,
    doc,
    onStatus: (status) => (someone.status = status),
    onPresence: (peer, body) => (body ? someone.peers.set(peer, new TextDecoder().decode(body)) : someone.peers.delete(peer)),
  });
  people.push(someone);
  return someone;
}

beforeEach(() => {
  network = new Network();
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  for (const { sync } of people.splice(0)) sync.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("two people see each other's changes", async () => {
  const ana = person("Hello");
  const ben = person();
  await vi.advanceTimersByTimeAsync(100);
  expect(ben.doc.toString()).toBe("Hello");
  expect(ana.status).toEqual({ connection: "online", saved: true, full: false });

  ben.doc.insert(5, "!");
  expect(ben.status.saved).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  expect(ana.doc.toString()).toBe("Hello!");
  expect(ana.status.saved).toBe(true);
  expect(ben.status.saved).toBe(true);
});

test("what comes from the server is not sent back", async () => {
  const ana = person();
  person();
  await vi.advanceTimersByTimeAsync(100);
  for (let i = 0; i < 10; i++) {
    ana.doc.insert(i, "x");
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(network.received).toBe(10);
});

test("edits made offline are merged when the connection is back", async () => {
  const ana = person("one two");
  const ben = person();
  await vi.advanceTimersByTimeAsync(100);
  network.reachable = false;
  for (const socket of [...network.sockets]) socket.end(1006);
  expect(ana.status).toMatchObject({ connection: "offline", saved: false });
  ana.doc.insert(3, " and a half");
  ben.doc.delete(0, 3);
  ben.doc.insert(0, "zero");
  await vi.advanceTimersByTimeAsync(5000);
  network.reachable = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ana.doc.toString()).toBe(ben.doc.toString());
  expect(ana.doc.toString()).toContain(" and a half two");
  expect(ana.doc.toString()).toContain("zero");
  expect(ana.status.saved && ben.status.saved).toBe(true);
});

test("waits longer after each failed attempt, but tries at once when asked", async () => {
  network.reachable = false;
  const ana = person("x");
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(network.attempts).toBeLessThan(60);
  network.reachable = true;
  ana.sync.reconnect();
  await vi.advanceTimersByTimeAsync(50);
  expect(ana.status.connection).toBe("online");
});

test("notices a connection that has died without saying so", async () => {
  const ana = person();
  await vi.advanceTimersByTimeAsync(100);
  network.silent = true;
  ana.doc.insert(0, "lost?");
  await vi.advanceTimersByTimeAsync(9000);
  expect(ana.status).toMatchObject({ connection: "online", saved: false });
  await vi.advanceTimersByTimeAsync(1100);
  expect(ana.status.connection).toBe("offline");
  network.silent = false;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(network.doc.toString()).toBe("lost?");
  expect(ana.status.saved).toBe(true);
});

test("holds changes back while paused, and loses none if the connection drops", async () => {
  const ana = person();
  const ben = person();
  await vi.advanceTimersByTimeAsync(100);
  ana.sync.pause();
  ben.doc.insert(0, "one ");
  await vi.advanceTimersByTimeAsync(100);
  expect(ana.doc.toString()).toBe("");
  network.sockets[0]!.end(1006);
  ben.doc.insert(4, "two");
  await vi.advanceTimersByTimeAsync(5000);
  expect(ana.doc.toString()).toBe("");
  ana.sync.resume();
  expect(ana.doc.toString()).toBe("one two");
});

test("stops sending to a full document but keeps reading", async () => {
  const ana = person();
  const ben = person();
  await vi.advanceTimersByTimeAsync(100);
  network.full = true;
  ana.doc.insert(0, "too much");
  await vi.advanceTimersByTimeAsync(100);
  expect(ana.status).toEqual({ connection: "online", saved: false, full: true });
  const { received } = network;
  ana.doc.insert(0, "more ");
  await vi.advanceTimersByTimeAsync(1000);
  expect(network.received).toBe(received);
  network.full = false;
  ben.doc.insert(0, "small");
  await vi.advanceTimersByTimeAsync(100);
  expect(ana.doc.toString()).toContain("small");
});

test("a large paste is sent in pieces", async () => {
  const ana = person();
  await vi.advanceTimersByTimeAsync(100);
  ana.doc.insert(0, "0123456789".repeat(100_000));
  await vi.advanceTimersByTimeAsync(200);
  expect(network.received).toBeGreaterThan(1);
  expect(network.doc.length).toBe(1_000_000);
  expect(ana.status.saved).toBe(true);
});

test("shows who is there until they or the connection go", async () => {
  const ana = person();
  const ben = person();
  await vi.advanceTimersByTimeAsync(100);
  ana.sync.setPresence(new TextEncoder().encode("Ana") as Uint8Array<ArrayBuffer>);
  await vi.advanceTimersByTimeAsync(100);
  expect([...ben.peers.values()]).toEqual(["Ana"]);
  network.sockets.at(-1)!.end(1006);
  expect(ben.peers.size).toBe(0);
});

test("an outdated page does not keep trying", async () => {
  const ana = person();
  await vi.advanceTimersByTimeAsync(100);
  network.sockets[0]!.end(4426);
  expect(ana.status.connection).toBe("outdated");
  await vi.advanceTimersByTimeAsync(100_000);
  expect(network.attempts).toBe(1);
});

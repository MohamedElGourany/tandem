import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Session } from "../web/session.ts";
import { Store } from "../web/store.ts";

/** No server in these tests: every connection fails. */
class NoSocket {
  onclose?: (event: { code: number }) => void;
  constructor() {
    setTimeout(() => this.onclose?.({ code: 1006 }), 0);
  }
  close(): void {}
}

let store: Store;
let id = 0;
const sessions: Session[] = [];

const open = async (document: string, options: { store?: Store | null; onStored?: (works: boolean) => void } = {}): Promise<Session> => {
  const session = await Session.open({ url: "ws://none", id: document, store, ...options });
  sessions.push(session);
  return session;
};

beforeEach(async () => {
  vi.stubGlobal("WebSocket", NoSocket);
  store = await Store.open();
  id++;
});

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  vi.unstubAllGlobals();
});

test("text is still there after closing and opening again", async () => {
  const first = await open(`a${id}`);
  first.doc.insert(0, "Shopping\nmilk");
  first.doc.delete(0, 1);
  await first.write();
  const second = await open(`a${id}`);
  expect(second.doc.toString()).toBe("hopping\nmilk");
  expect(second.doc.operations).toBe(first.doc.operations);
});

test("many small updates are joined into one", async () => {
  const first = await open(`a${id}`);
  for (let i = 0; i < 150; i++) {
    first.doc.insert(i, "x");
    await first.write();
  }
  expect((await store.load(`a${id}`)).updates).toHaveLength(150);
  await first.close();
  const second = await open(`a${id}`);
  expect((await store.load(`a${id}`)).updates).toHaveLength(1);
  second.doc.insert(0, "y");
  await second.write();
  const third = await open(`a${id}`);
  expect(third.doc.toString()).toBe(`y${"x".repeat(150)}`);
});

test("joining keeps what another tab has added since", async () => {
  const first = await open(`a${id}`);
  first.doc.insert(0, "one");
  await first.write();
  const { last } = await store.load(`a${id}`);
  const joined = first.doc.encode();
  first.doc.insert(3, " two");
  await first.write();
  await store.compact(`a${id}`, last!, joined);
  const second = await open(`a${id}`);
  expect(second.doc.toString()).toBe("one two");
});

test("tabs of one browser see each other without a server", async () => {
  const first = await open(`a${id}`);
  const second = await open(`a${id}`);
  first.doc.insert(0, "from the first tab");
  await vi.waitFor(() => expect(second.doc.toString()).toBe("from the first tab"));
  second.doc.insert(0, "Hi ");
  await vi.waitFor(() => expect(first.doc.toString()).toBe("Hi from the first tab"));
  // Each update was stored by the tab it came from, and only there.
  expect((await store.load(`a${id}`)).updates).toHaveLength(2);

  first.pause();
  second.doc.insert(0, "Oh ");
  await second.write();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(first.doc.toString()).toBe("Hi from the first tab");
  first.resume();
  expect(first.doc.toString()).toBe("Oh Hi from the first tab");
});

test("says when the browser stops storing, and catches up later", async () => {
  const reports: boolean[] = [];
  const session = await open(`a${id}`, { onStored: (works) => reports.push(works) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const append = vi.spyOn(store, "append").mockRejectedValue(new Error("no space"));
  session.doc.insert(0, "one ");
  await session.write();
  expect(reports).toEqual([false]);
  append.mockRestore();
  session.doc.insert(4, "two");
  await session.write();
  expect(reports).toEqual([false, true]);
  const again = await open(`a${id}`);
  expect(again.doc.toString()).toBe("one two");
});

test("a document opens even if what the browser stored is damaged", async () => {
  await store.append(`a${id}`, Uint8Array.from([1, 2, 3]));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const session = await open(`a${id}`);
  expect(session.works).toBe(false);
  session.doc.insert(0, "text");
  expect(session.doc.toString()).toBe("text");
  vi.restoreAllMocks();
});

test("lists documents by their first line and forgets them on request", async () => {
  const session = await open(`a${id}`);
  session.doc.insert(0, "\n\n  The title  \nand more");
  await session.close();
  expect((await store.list())[0]).toMatchObject({ id: `a${id}`, title: "The title" });
  await store.forget(`a${id}`);
  expect((await store.list()).map((document) => document.id)).not.toContain(`a${id}`);
  expect(await store.load(`a${id}`)).toEqual({ updates: [], last: null });
});

test("an empty document that was only looked at is not listed", async () => {
  const session = await open(`a${id}`);
  await session.close();
  expect((await store.list()).map((document) => document.id)).not.toContain(`a${id}`);
});

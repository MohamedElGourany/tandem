import { expect, test } from "vitest";
import { documentInLink, newDocumentId } from "../web/link.ts";
import { cleanName, decodePresence, encodePresence, type Presence } from "../web/presence.ts";

const read = (value: unknown): Presence | null => decodePresence(new TextEncoder().encode(JSON.stringify(value)));

test("presence survives the trip and fits into the limit of the server", () => {
  const clock = 2 ** 40;
  const presence: Presence = {
    name: "👩‍💻".repeat(32),
    color: 7,
    selection: { anchor: { client: Number.MAX_SAFE_INTEGER, clock, side: "after" }, head: "end" },
  };
  const bytes = encodePresence({ ...presence, name: cleanName(presence.name) });
  expect(bytes.length).toBeLessThanOrEqual(512);
  expect(decodePresence(bytes)).toEqual({ ...presence, name: cleanName(presence.name) });
  expect(read({ name: "Ana", color: 1 })).toEqual({ name: "Ana", color: 1, selection: null });
});

test("presence from others is not trusted", () => {
  expect(decodePresence(Uint8Array.from([255, 0]))).toBe(null);
  expect(read(null)).toBe(null);
  expect(read("text")).toBe(null);
  expect(read({})).toEqual({ name: "Someone", color: 0, selection: null });
  expect(read({ name: " \u202e\u200b\n ", color: -9 })).toEqual({ name: "Someone", color: 1, selection: null });
  expect(read({ name: "x".repeat(400), color: 1.5 })?.name).toHaveLength(32);
  for (const anchor of [[1, 2], [1, -2, 1], ["1", 2, 1], [1, 2.5, 1], { client: 1 }, "middle"]) {
    expect(read({ name: "Ana", color: 0, anchor, head: "end" })?.selection).toBe(null);
  }
});

test("links hold a random document id", () => {
  const id = newDocumentId();
  expect(documentInLink(`#${id}`)).toBe(id);
  expect(newDocumentId()).not.toBe(id);
  for (const hash of ["", "#", `#${id}x`, `#${id.slice(1)}`, `#${"i".repeat(26)}`, `#${"A".repeat(26)}`]) {
    expect(documentInLink(hash)).toBe(null);
  }
});

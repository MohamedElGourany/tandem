import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { Doc, encodeUpdate, FormatError, History, type Op } from "../crdt/index.ts";
import { file } from "../spec/generate.ts";

const { damaged } = JSON.parse(readFileSync(file, "utf8")) as { damaged: { hex: string; reads: string | null }[] };

test("damaged updates are either refused as a whole or safe to apply", () => {
  for (const { hex, reads } of damaged) {
    const update = Uint8Array.from(Buffer.from(hex, "hex"));
    const doc = new Doc();
    doc.insert(0, "text");
    if (reads === null) {
      expect(() => doc.apply(update)).toThrow(FormatError);
      expect(doc.toString()).toBe("text");
    } else {
      doc.apply(update);
      expect(doc.toString().length).toBe(doc.length);
      doc.insert(0, "still ");
    }
  }
});

test("operations that point at something that is not a character do no harm", () => {
  // Client 7 types two characters and deletes one. 7:2 is therefore a deletion.
  const start: Op[] = [
    { kind: "insert", client: 7, clock: 0, len: 2, text: "ab", side: "right", parent: null },
    { kind: "delete", client: 7, clock: 2, len: 1, target: { client: 7, clock: 0 }, step: 1 },
  ];
  const strange: Op[] = [
    { kind: "insert", client: 8, clock: 0, len: 2, text: "xy", side: "left", parent: { client: 7, clock: 2 } },
    { kind: "delete", client: 9, clock: 0, len: 2, target: { client: 7, clock: 1 }, step: 1 },
  ];
  const a = new Doc();
  a.applyOps([...start, ...strange]);
  const b = new Doc();
  b.applyOps([...start, ...strange.toReversed()]);
  expect(a.toString()).toBe("xy");
  expect(b.toString()).toBe("xy");
  const copy = new Doc();
  copy.apply(a.encode());
  expect(copy.toString()).toBe("xy");
});

test("operations that wait for each other are never applied", () => {
  const doc = new Doc();
  doc.applyOps([
    { kind: "insert", client: 1, clock: 0, len: 1, text: "a", side: "right", parent: { client: 2, clock: 0 } },
    { kind: "insert", client: 2, clock: 0, len: 1, text: "b", side: "right", parent: { client: 1, clock: 0 } },
  ]);
  expect(doc.toString()).toBe("");
  expect(doc.incomplete).toBe(true);
});

test("deletions of deletions cannot blow up the history", () => {
  // Each one refers to all operations before it, so the clock doubles every time.
  const ops: Op[] = [{ kind: "insert", client: 7, clock: 0, len: 1, text: "x", side: "right", parent: null }];
  for (let clock = 1; clock < 2 ** 40; clock *= 2) {
    ops.push({ kind: "delete", client: 7, clock, len: clock, target: { client: 7, clock: 0 }, step: 1 });
  }
  const bomb = encodeUpdate(ops);
  expect(bomb.length).toBeLessThan(500);
  const doc = new Doc();
  doc.apply(bomb);
  expect(doc.operations).toBe(2 ** 40);
  doc.insert(0, "still fine");
  const history = new History(doc);
  expect(history.length).toBe(12);
  expect(history.at(12).before).toBe("still fin");
});

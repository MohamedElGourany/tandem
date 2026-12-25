import { expect, test } from "vitest";
import { Doc, type TextChange } from "../crdt/index.ts";

const make = (client: number, text = ""): Doc => {
  const doc = new Doc({ client });
  if (text) doc.insert(0, text);
  return doc;
};

/** Gives both docs everything the other has. */
const sync = (a: Doc, b: Doc): void => {
  const forB = a.encode(b.state());
  a.apply(b.encode(a.state()));
  b.apply(forB);
};

test("inserts and deletes like a string", () => {
  const doc = make(1, "Hello world");
  doc.insert(5, ", dear");
  doc.delete(0, 1);
  doc.insert(0, "J");
  expect(doc.toString()).toBe("Jello, dear world");
  expect(doc.length).toBe(17);
  doc.delete(0, doc.length);
  expect(doc.toString()).toBe("");
});

test("rejects positions outside the text", () => {
  const doc = make(1, "abc");
  expect(() => doc.insert(4, "x")).toThrow(RangeError);
  expect(() => doc.insert(-1, "x")).toThrow(RangeError);
  expect(() => doc.delete(2, 2)).toThrow(RangeError);
  expect(doc.toString()).toBe("abc");
});

test("typing makes one block, and so does deleting it again", () => {
  const doc = make(1);
  for (const [i, char] of [..."the quick brown fox"].entries()) doc.insert(i, char);
  expect(doc.blocks).toBe(1);
  for (let i = 0; i < 6; i++) doc.delete(doc.length - 1, 1);
  expect(doc.toString()).toBe("the quick bro");
  expect(doc.blocks).toBe(2);
  while (doc.length > 0) doc.delete(doc.length - 1, 1);
  expect(doc.blocks).toBe(1);
  // Nineteen letters and two runs of operations, not a record per key press.
  expect(doc.encode().length).toBeLessThan(19 + 15);
});

test("two copies merge concurrent edits", () => {
  const a = make(1, "The cat sat.");
  const b = make(2);
  sync(a, b);
  a.insert(4, "black ");
  b.delete(8, 3);
  b.insert(8, "slept");
  sync(a, b);
  expect(a.toString()).toBe("The black cat slept.");
  expect(b.toString()).toBe(a.toString());
});

test("sends only what the other copy lacks", () => {
  const a = make(1, "x".repeat(10_000));
  const b = make(2);
  sync(a, b);
  a.insert(5000, "!");
  expect(a.encode(b.state()).length).toBeLessThan(20);
  a.delete(0, 5000);
  expect(a.encode(b.state()).length).toBeLessThan(25);
  sync(a, b);
  expect(b.toString()).toBe(a.toString());
  expect(a.missing(b.state())).toEqual([]);
});

test("applies updates twice, and in the wrong order", () => {
  const a = make(1);
  const updates: Uint8Array[] = [];
  for (const [i, word] of ["one ", "two ", "three "].entries()) {
    const before = a.state();
    a.insert(a.length, word);
    if (i === 1) a.delete(0, 1);
    updates.push(a.encode(before));
  }
  const b = make(2);
  b.apply(updates[2]!);
  expect(b.toString()).toBe("");
  expect(b.incomplete).toBe(true);
  b.apply(updates[1]!);
  b.apply(updates[2]!);
  b.apply(updates[0]!);
  b.apply(updates[1]!);
  expect(b.toString()).toBe("ne two three ");
  expect(b.incomplete).toBe(false);
});

test("applies the new part of an update that overlaps", () => {
  const a = make(1, "abc");
  const b = make(2);
  sync(a, b);
  a.insert(3, "def");
  b.apply(a.encode());
  expect(b.toString()).toBe("abcdef");
});

test("paragraphs typed in the same place at the same time are not mixed", () => {
  const start = make(1, "Dear all,\n\nBest wishes");
  // A types forwards. B writes the second half first and then goes back.
  const [a, b, c] = [make(20), make(10), make(30)] as [Doc, Doc, Doc];
  for (const doc of [a, b, c]) doc.apply(start.encode());
  const at = 10;
  const typed = "the meeting is on monday. ";
  for (const [i, char] of [...typed].entries()) a.insert(at + i, char);
  const [first, second] = ["LUNCH IS AT NOON, ", "AS ALWAYS. "] as const;
  for (const [i, char] of [...second].entries()) b.insert(at + i, char);
  for (const [i, char] of [...first].entries()) b.insert(at + i, char);
  // C types every character in front of the one before.
  for (const char of "0123456789") c.insert(at, char);

  sync(a, b);
  sync(b, c);
  sync(a, c);
  sync(a, b);
  const text = a.toString();
  expect(b.toString()).toBe(text);
  expect(c.toString()).toBe(text);
  expect(text).toContain(typed);
  expect(text).toContain(first + second);
  expect(text).toContain("9876543210");
});

test("never cuts an emoji in half", () => {
  const doc = make(1, "a😀b");
  doc.insert(2, "x"); // between the two halves
  expect(doc.toString()).toBe("ax😀b");
  doc.delete(3, 1); // the second half only
  expect(doc.toString()).toBe("axb");
  doc.insert(0, "👍");
  doc.insert(1, "😀");
  expect(doc.toString()).toBe("😀👍axb");
  doc.insert(0, "\ud83d broken \udc4d");
  expect(doc.toString().isWellFormed()).toBe(true);

  const other = make(2);
  sync(doc, other);
  expect(other.toString()).toBe(doc.toString());
});

test("line breaks and a byte order mark survive the trip", () => {
  const a = make(1, "\ufeffone\r\ntwo\rthree\n");
  expect(a.toString()).toBe("\ufeffone\ntwo\nthree\n");
  const b = make(2);
  sync(a, b);
  expect(b.toString()).toBe(a.toString());
});

test("reported changes rebuild the text", () => {
  const a = make(1, "one two three");
  const b = make(2);
  let mirror = "";
  b.onChange((changes: readonly TextChange[]) => {
    for (const { at, removed, inserted } of changes) mirror = mirror.slice(0, at) + inserted + mirror.slice(at + removed);
  });
  sync(a, b);
  a.delete(4, 4);
  a.insert(0, "zero ");
  a.insert(a.length, " four");
  b.insert(3, "!");
  sync(a, b);
  expect(mirror).toBe(b.toString());
  expect(mirror).toBe(a.toString());
});

test("anchors stay with their character", () => {
  const a = make(1, "one two three");
  const b = make(2);
  sync(a, b);
  const before = a.anchor(4, "before");
  const after = a.anchor(4, "after");
  expect(b.resolve(before)).toBe(4);

  b.insert(4, "and ");
  sync(a, b);
  expect(a.resolve(before)).toBe(8);
  expect(a.resolve(after)).toBe(4);

  // When the character goes, the anchor marks the gap it left.
  b.delete(7, 4);
  sync(a, b);
  expect(a.toString()).toBe("one and three");
  expect(a.resolve(before)).toBe(7);

  expect(a.resolve(a.anchor(0, "after"))).toBe(0);
  expect(a.resolve("end")).toBe(a.length);
  expect(a.resolve({ client: 99, clock: 0, side: "after" })).toBe(null);
  a.insert(0, "😀");
  expect(a.resolve(a.anchor(2, "after"))).toBe(2);
});

test("large updates can be split", () => {
  const a = make(1, "0123456789😀".repeat(5000));
  a.delete(100, 50);
  a.insert(7, "seven");
  const parts = a.encodeSplit(new Map(), 10_000);
  expect(parts.length).toBeGreaterThan(5);
  for (const part of parts) expect(part.length).toBeLessThanOrEqual(10_000);
  const b = make(2);
  for (const part of parts) b.apply(part);
  expect(b.toString()).toBe(a.toString());
  expect(b.incomplete).toBe(false);
});

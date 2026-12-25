import { expect, test } from "vitest";
import { diff, shift } from "../web/diff.ts";
import { Random } from "./random.ts";

test("finds the edit around the cursor", () => {
  expect(diff("same", "same")).toBe(null);
  expect(diff("aaa", "aaaa", 2)).toEqual({ at: 1, removed: 0, inserted: "a" });
  expect(diff("aaa", "aaaa", 4)).toEqual({ at: 3, removed: 0, inserted: "a" });
  expect(diff("aaa", "aa", 1)).toEqual({ at: 1, removed: 1, inserted: "" });
  expect(diff("teh end", "the end", 3)).toEqual({ at: 1, removed: 2, inserted: "he" });
  expect(diff("hello", "", 0)).toEqual({ at: 0, removed: 5, inserted: "" });
  expect(diff("one two", "one three", 9)).toEqual({ at: 5, removed: 2, inserted: "hree" });
});

test("does not cut an emoji in half", () => {
  // These two share their first half, and the pair after it shares the second.
  expect(diff("😀", "😁", 2)).toEqual({ at: 0, removed: 2, inserted: "😁" });
  const [a, b] = ["\u{1f600}", "\u{1fa00}"];
  expect(a[1]).toBe(b[1]);
  expect(diff(`x${a}`, `x${b}`, 3)).toEqual({ at: 1, removed: 2, inserted: b });
});

test("always describes the change exactly", () => {
  const random = new Random(5);
  const parts = ["a", "b", "ab", "😀", "😁", "\u{1fa00}", "\n"];
  const text = (): string => Array.from({ length: random.below(6) }, () => random.pick(parts)).join("");
  for (let i = 0; i < 20_000; i++) {
    const before = text();
    const after = text();
    const change = diff(before, after, random.below(after.length + 1));
    if (!change) {
      expect(before).toBe(after);
      continue;
    }
    const { at, removed, inserted } = change;
    expect(before.slice(0, at) + inserted + before.slice(at + removed)).toBe(after);
    expect(inserted.isWellFormed() && before.slice(at, at + removed).isWellFormed()).toBe(true);
  }
});

test("moves positions along with the text", () => {
  const insert = { at: 4, removed: 0, inserted: "xyz" };
  expect([3, 4, 5].map((position) => shift(position, insert))).toEqual([3, 4, 8]);
  expect(shift(4, insert, true)).toBe(7);
  const replace = { at: 4, removed: 3, inserted: "x" };
  expect([4, 5, 7, 9].map((position) => shift(position, replace))).toEqual([4, 4, 5, 7]);
});

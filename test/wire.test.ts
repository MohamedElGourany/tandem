import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  decodeState,
  decodeUpdate,
  dropFirst,
  encodeState,
  encodeUpdate,
  FormatError,
  OpList,
  takeFirst,
  type Op,
} from "../crdt/wire.ts";
import { file, generate } from "../spec/generate.ts";

interface Vectors {
  updates: { name: string; hex: string; ops: Op[] }[];
  states: { name: string; hex: string; state: [number, number][] }[];
  invalid: { name: string; hex: string; reason: string }[];
  invalidStates: { name: string; hex: string; reason: string }[];
  joins: { name: string; ops: Op[]; joined: Op[] }[];
  damaged: { hex: string; reads: string | null }[];
}

const text = readFileSync(file, "utf8");
const vectors = JSON.parse(text) as Vectors;
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const hex = (data: Uint8Array): string => Buffer.from(data).toString("hex");

test("the vectors are what the generator writes", () => {
  expect(generate()).toBe(text);
});

describe("updates", () => {
  test.each(vectors.updates)("$name", ({ hex: encoded, ops }) => {
    expect(hex(encodeUpdate(ops))).toBe(encoded);
    expect(decodeUpdate(bytes(encoded))).toEqual(ops);
  });

  test("cutting an operation in two and joining it again changes nothing", () => {
    for (const { ops } of vectors.updates) {
      for (const op of ops) {
        for (let at = 1; at < op.len; at++) {
          const list = new OpList();
          list.push(takeFirst(op, at));
          list.push(dropFirst(op, at));
          expect(list.ops).toEqual([op]);
        }
      }
    }
  });
});

describe("states", () => {
  test.each(vectors.states)("$name", ({ hex: encoded, state }) => {
    expect(hex(encodeState(new Map(state.toReversed())))).toBe(encoded);
    expect([...decodeState(bytes(encoded))]).toEqual(state);
  });
});

describe("refuses", () => {
  test.each(vectors.invalid)("$name", ({ hex: encoded, reason }) => {
    expect(() => decodeUpdate(bytes(encoded))).toThrow(new FormatError(reason));
  });
  test.each(vectors.invalidStates)("a state with $name", ({ hex: encoded, reason }) => {
    expect(() => decodeState(bytes(encoded))).toThrow(new FormatError(reason));
  });
});

test("damaged updates read the same as recorded", () => {
  for (const { hex: encoded, reads } of vectors.damaged) {
    if (reads === null) expect(() => decodeUpdate(bytes(encoded))).toThrow(FormatError);
    else expect(hex(encodeUpdate(decodeUpdate(bytes(encoded))))).toBe(reads);
  }
});

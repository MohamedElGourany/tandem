/**
 * Writes vectors.json, which the TypeScript and the Rust implementation are both
 * tested against. Run it with `node spec/generate.ts` after a change to the format.
 */

import { writeFileSync } from "node:fs";
import { decodeState, decodeUpdate, encodeState, encodeUpdate, OpList, type Op, type StateVector } from "../crdt/wire.ts";
import { Random } from "../test/random.ts";

const insert = (client: number, clock: number, text: string, parent: [number, number] | null, side: "left" | "right" = "right"): Op => ({
  kind: "insert",
  client,
  clock,
  len: [...text].length,
  text,
  side,
  parent: parent && { client: parent[0], clock: parent[1] },
});

const remove = (client: number, clock: number, len: number, target: [number, number], step: 1 | -1 = 1): Op => ({
  kind: "delete",
  client,
  clock,
  len,
  target: { client: target[0], clock: target[1] },
  step,
});

const BIG = Number.MAX_SAFE_INTEGER;

const updates: { name: string; ops: Op[] }[] = [
  { name: "nothing", ops: [] },
  { name: "a word at the start", ops: [insert(7, 0, "Hello", null)] },
  { name: "typing on", ops: [insert(7, 5, "!", [7, 4])] },
  { name: "typing on after a deletion", ops: [remove(7, 5, 1, [7, 4]), insert(7, 6, "y", [7, 5])] },
  { name: "a left child of someone else's character", ops: [insert(9, 0, "x", [7, 2], "left")] },
  { name: "the shortest long run", ops: [insert(7, 0, "12345678", null)] },
  { name: "the longest short run", ops: [insert(7, 0, "1234567", null)] },
  { name: "deleting backwards", ops: [insert(7, 0, "Hello", null), remove(7, 5, 3, [7, 4], -1), insert(7, 8, "p", [7, 1])] },
  { name: "deleting forwards from someone else", ops: [remove(9, 0, 300, [7, 100])] },
  {
    name: "two people in turn",
    ops: [
      insert(BIG, 0, "abc", null),
      insert(3, 0, "de", [BIG, 2]),
      insert(BIG, 3, "f", [3, 1]),
      remove(3, 2, 2, [BIG, 0]),
      insert(3, 4, "g", [12, 1000], "left"),
      remove(BIG, 4, 1, [12, 990]),
    ],
  },
  { name: "characters of every width", ops: [insert(7, 0, "\ufeffaé€😀\u0000\n", null), insert(8, 0, "👩‍💻", [7, 4])] },
  { name: "large numbers", ops: [insert(BIG, 2 ** 40 - 3, "zz", [BIG - 1, 2 ** 40 - 1])] },
];

const states: { name: string; state: [number, number][] }[] = [
  { name: "nothing", state: [] },
  { name: "sorted by client", state: [[1, 5], [300, 1], [BIG, 2 ** 40]] },
];

const invalid: { name: string; hex: string }[] = [
  { name: "no bytes", hex: "" },
  { name: "another version", hex: "02000000" },
  { name: "ends inside the header", hex: "010107" },
  { name: "more clients than bytes", hex: "01ffff03" },
  { name: "more operations than bytes", hex: "0101070000ffff7f" },
  { name: "a number with a needless zero byte", hex: "01018700000000" },
  { name: "a client above 2^53 - 1", hex: "01018080808080808010000000" },
  { name: "a client listed twice", hex: "010107000107" + "00" },
  { name: "an author that is not listed", hex: "010107000001" + "240100" + "61" },
  { name: "an author that is only listed as a reference", hex: "01010700010901" + "240100" + "61" },
  { name: "a reference to a client that is not listed", hex: "010107000001" + "300200" + "61" },
  { name: "a left child of the start", hex: "010107000001" + "3100" + "61" },
  { name: "deleting the start", hex: "010107000001" + "3200" },
  { name: "continuing before the first operation", hex: "010107000001" + "28" + "61" },
  { name: "a continued left child", hex: "010107050001" + "29" + "61" },
  { name: "a character that is its own parent", hex: "010107000001" + "2000" + "61" },
  { name: "a deletion that reaches itself", hex: "010107050001" + "4208" },
  { name: "a deletion past the first character", hex: "010107050001" + "4300" },
  { name: "a clock beyond the limit", hex: "010107ffffffffff1f0001" + "48" + "6161" },
  { name: "too little text", hex: "010107000001" + "5000" + "61" },
  { name: "too much text", hex: "010107000001" + "3000" + "6161" },
  { name: "text that is not UTF-8", hex: "010107000001" + "3000" + "ff" },
  { name: "an encoded surrogate", hex: "010107000001" + "3000" + "eda080" },
  { name: "an overlong encoding", hex: "010107000001" + "3000" + "c1a1" },
  { name: "a carriage return", hex: "010107000001" + "3000" + "0d" },
];

const invalidStates: { name: string; hex: string }[] = [
  { name: "clients out of order", hex: "010209010701" },
  { name: "a client listed twice", hex: "010207010701" },
  { name: "an entry without operations", hex: "01010700" },
  { name: "trailing bytes", hex: "0101070100" },
  { name: "another version", hex: "0200" },
  { name: "ends too early", hex: "010207" },
];

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Random damage to valid updates. The two decoders must agree on every single one. */
function damaged(count: number): { hex: string; reads: string | null }[] {
  const random = new Random(53);
  const sources = updates.map(({ ops }) => encodeUpdate(ops)).filter((bytes) => bytes.length > 4);
  const cases = new Map<string, string | null>();
  while (cases.size < count) {
    let bytes = [...random.pick(sources)];
    for (let n = random.below(3); n >= 0; n--) {
      const at = random.below(bytes.length);
      const action = random.next();
      if (action < 0.5) bytes[at] = bytes[at]! ^ (1 << random.below(8));
      else if (action < 0.7) bytes.splice(at, 1);
      else if (action < 0.9) bytes.splice(at, 0, random.below(256));
      else bytes = bytes.slice(0, Math.max(1, at));
    }
    let reads: string | null = null;
    try {
      reads = toHex(encodeUpdate(decodeUpdate(Uint8Array.from(bytes))));
    } catch {
      // Refused, which is the expected answer for most of these.
    }
    cases.set(toHex(Uint8Array.from(bytes)), reads);
  }
  return [...cases].map(([hex, reads]) => ({ hex, reads }));
}

/** Operations as they come in from single key presses, and what they become when joined. */
const joins: { name: string; ops: Op[] }[] = [
  { name: "typing", ops: [insert(7, 0, "a", null), insert(7, 1, "b", [7, 0]), insert(7, 2, "😀", [7, 1])] },
  { name: "backspace", ops: [remove(7, 9, 1, [7, 8]), remove(7, 10, 1, [7, 7]), remove(7, 11, 2, [7, 6], -1)] },
  { name: "delete key", ops: [remove(7, 9, 1, [8, 1]), remove(7, 10, 1, [8, 2]), remove(7, 11, 1, [8, 4])] },
  { name: "back and forth", ops: [remove(7, 9, 1, [8, 1]), remove(7, 10, 1, [8, 2]), remove(7, 11, 1, [8, 1])] },
  { name: "another client in between", ops: [insert(7, 0, "a", null), insert(8, 0, "b", null), insert(7, 1, "c", [7, 0])] },
  { name: "typing elsewhere", ops: [insert(7, 0, "ab", null), insert(7, 2, "c", [7, 0]), insert(7, 3, "d", [7, 2], "left")] },
];

/** Why this implementation refuses the bytes. Others may word it differently. */
function reason(read: (bytes: Uint8Array) => unknown, hex: string): string {
  try {
    read(Uint8Array.from(Buffer.from(hex, "hex")));
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${hex} should have been refused`);
}

function joined(ops: Op[]): Op[] {
  const list = new OpList();
  for (const op of ops) list.push(op);
  return list.ops;
}

export function generate(): string {
  const vectors = {
    updates: updates.map(({ name, ops }) => ({ name, hex: toHex(encodeUpdate(ops)), ops })),
    states: states.map(({ name, state }) => ({ name, hex: toHex(encodeState(new Map(state) satisfies StateVector)), state })),
    invalid: invalid.map((entry) => ({ ...entry, reason: reason(decodeUpdate, entry.hex) })),
    invalidStates: invalidStates.map((entry) => ({ ...entry, reason: reason(decodeState, entry.hex) })),
    joins: joins.map(({ name, ops }) => ({ name, ops, joined: joined(ops) })),
    damaged: damaged(1500),
  };
  const lines = Object.entries(vectors).map(
    ([key, cases]) => `  ${JSON.stringify(key)}: [\n${cases.map((entry) => `    ${JSON.stringify(entry)}`).join(",\n")}\n  ]`,
  );
  return `{\n${lines.join(",\n")}\n}\n`;
}

export const file = new URL("vectors.json", import.meta.url);

if (import.meta.main) writeFileSync(file, generate());

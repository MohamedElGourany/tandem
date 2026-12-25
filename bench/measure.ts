/** Measures one library on one session and prints JSON. run.ts gives each run a process of its own. */

import * as Y from "yjs";
import { decodeState, Doc, encodeState, encodeUpdate } from "../crdt/index.ts";
import { scattered, writingSession, type Edit } from "./session.ts";

/** What both libraries are asked to do. */
interface Copy {
  /** Applies an edit and returns the update to send for it. */
  edit(edit: Edit): Uint8Array;
  apply(update: Uint8Array): void;
  state(): Uint8Array;
  missing(state: Uint8Array): Uint8Array;
  encode(): Uint8Array;
  text(): string;
}

function tandem(): Copy {
  const doc = new Doc();
  return {
    edit({ at, remove, insert }) {
      const since = doc.operations;
      if (remove) doc.delete(at, remove);
      if (insert) doc.insert(at, insert);
      return encodeUpdate(doc.missing(new Map(), since));
    },
    apply: (update) => doc.apply(update),
    state: () => encodeState(doc.state()),
    missing: (state) => doc.encode(decodeState(state)),
    encode: () => doc.encode(),
    text: () => doc.toString(),
  };
}

function yjs(options: { gc: boolean; v2: boolean }): Copy {
  const doc = new Y.Doc({ gc: options.gc });
  const text = doc.getText("text");
  let last = new Uint8Array() as Uint8Array;
  doc.on(options.v2 ? "updateV2" : "update", (update: Uint8Array) => (last = update));
  return {
    edit({ at, remove, insert }) {
      doc.transact(() => {
        if (remove) text.delete(at, remove);
        if (insert) text.insert(at, insert);
      });
      return last;
    },
    apply: (update) => (options.v2 ? Y.applyUpdateV2(doc, update) : Y.applyUpdate(doc, update)),
    state: () => Y.encodeStateVector(doc),
    missing: (state) => (options.v2 ? Y.encodeStateAsUpdateV2(doc, state) : Y.encodeStateAsUpdate(doc, state)),
    encode: () => (options.v2 ? Y.encodeStateAsUpdateV2(doc) : Y.encodeStateAsUpdate(doc)),
    text: () => text.toString(),
  };
}

const libraries: Record<string, () => Copy> = {
  tandem,
  yjs: () => yjs({ gc: true, v2: false }),
  "yjs-v2": () => yjs({ gc: true, v2: true }),
  "yjs-history": () => yjs({ gc: false, v2: false }),
};
const sessions: Record<string, (edits: number) => Edit[]> = { writing: writingSession, scattered };

function memory(): number {
  gc!();
  gc!();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}

const [library, session, count] = process.argv.slice(2) as [string, string, string];
const create = libraries[library]!;
const edits = sessions[session]!(Number(count));

/** Milliseconds since the last call. */
let started = 0;
const lap = (): number => {
  const now = performance.now();
  const time = now - started;
  started = now;
  return time;
};

const memoryBefore = memory();
const author = create();
let updateBytes = 0;
lap();
for (const edit of edits) updateBytes += author.edit(edit).length;
const editMs = lap();
const memoryAfterEditing = memory() - memoryBefore;

const file = author.encode();
const text = author.text();
const reader = create();
const memoryBeforeLoad = memory();
lap();
reader.apply(file);
const loadMs = lap();
if (reader.text() !== text) throw new Error("the copies differ");
const memoryLoaded = memory() - memoryBeforeLoad;

// Another copy gets every update on its own, as it would while both are online.
const follower = create();
const source = create();
const updates = edits.map((edit) => source.edit(edit));
lap();
for (const update of updates) follower.apply(update);
const followMs = lap();
if (follower.text() !== text) throw new Error("the copies differ");

// Someone comes back after missing the last hundred key presses.
const state = reader.state();
for (let i = 0; i < 100; i++) author.edit({ at: 1000 + i, remove: 0, insert: "x" });
const catchUpBytes = author.missing(state).length;

// Uses `edits` once more. Otherwise it could be collected early and spoil the memory numbers.
if (edits.length !== Number(count)) throw new Error("wrong number of edits");

const result = {
  length: text.length,
  editMs,
  followMs,
  updateBytes,
  memoryAfterEditing,
  fileBytes: file.length,
  loadMs,
  memoryLoaded,
  catchUpBytes,
};
export type Result = typeof result;
console.log(JSON.stringify(result));

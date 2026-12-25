import { expect, test } from "vitest";
import { Doc, UndoManager } from "../crdt/index.ts";
import { Random } from "./random.ts";

const setup = (text = "") => {
  const doc = new Doc({ client: 1 });
  if (text) doc.insert(0, text);
  let time = 0;
  const undo = new UndoManager(doc, { now: () => time });
  return { doc, undo, wait: () => (time += 1000) };
};

test("undoes and redoes in steps", () => {
  const { doc, undo, wait } = setup();
  doc.insert(0, "Hel");
  doc.insert(3, "lo"); // follows at once, so it is one step with the line above
  wait();
  doc.insert(5, " world");
  wait();
  doc.delete(0, 5);
  expect(doc.toString()).toBe(" world");
  undo.undo();
  expect(doc.toString()).toBe("Hello world");
  undo.undo();
  expect(doc.toString()).toBe("Hello");
  undo.undo();
  expect(doc.toString()).toBe("");
  expect(undo.canUndo).toBe(false);
  expect(undo.undo()).toEqual([]);
  for (const text of ["Hello", "Hello world", " world", " world"]) {
    undo.redo();
    expect(doc.toString()).toBe(text);
  }
  expect(undo.canRedo).toBe(false);
});

test("quick edits count as one step only where they touch", () => {
  const { doc, undo } = setup("some text");
  doc.insert(4, "a");
  doc.insert(5, "bc");
  doc.delete(6, 1);
  doc.insert(6, "d"); // one step up to here: "some" + "abd"
  doc.insert(0, "x");
  doc.delete(9, 4);
  expect(doc.toString()).toBe("xsomeabd ");
  undo.undo();
  expect(doc.toString()).toBe("xsomeabd text");
  undo.undo();
  expect(doc.toString()).toBe("someabd text");
  undo.undo();
  expect(doc.toString()).toBe("some text");
});

test("a new edit clears what could be redone", () => {
  const { doc, undo } = setup();
  doc.insert(0, "abc");
  undo.undo();
  expect(undo.canRedo).toBe(true);
  doc.insert(0, "x");
  expect(undo.canRedo).toBe(false);
});

test("leaves the edits of others alone", () => {
  const { doc, undo } = setup("one three");
  const other = new Doc({ client: 2 });
  other.apply(doc.encode());

  doc.insert(4, "two ");
  other.apply(doc.encode(other.state()));
  other.insert(5, "WWW"); // inside of "two"
  other.insert(0, "zero ");
  doc.apply(other.encode(doc.state()));
  expect(doc.toString()).toBe("zero one tWWWwo three");

  undo.undo();
  expect(doc.toString()).toBe("zero one WWWthree");
  undo.redo();
  expect(doc.toString()).toBe("zero one tWWWwo three");
  other.apply(doc.encode(other.state()));
  expect(other.toString()).toBe(doc.toString());
});

test("brings deleted text back where it was, around what others wrote there", () => {
  const { doc, undo } = setup("keep [remove this] keep");
  const other = new Doc({ client: 2 });
  other.apply(doc.encode());
  doc.delete(5, 13);
  other.insert(12, " (or not)");
  doc.apply(other.encode(doc.state()));
  expect(doc.toString()).toBe("keep  (or not) keep");
  undo.undo();
  expect(doc.toString()).toBe("keep [remove (or not) this] keep");
});

test("skips a step when others have already deleted its text", () => {
  const { doc, undo, wait } = setup();
  doc.insert(0, "a");
  wait();
  doc.insert(1, "b");
  const other = new Doc({ client: 2 });
  other.apply(doc.encode());
  other.delete(1, 1);
  doc.apply(other.encode(doc.state()));
  undo.undo();
  expect(doc.toString()).toBe("");
});

test("without other people, undoing everything and redoing it retraces every version", () => {
  for (let seed = 0; seed < 150; seed++) {
    const random = new Random(seed);
    const { doc, undo, wait } = setup("start 😀");
    let versions = [doc.toString()];
    let at = 0;
    for (let step = 0; step < 40; step++) {
      wait();
      const action = random.next();
      if (action < 0.35) {
        undo.undo();
        at = Math.max(0, at - 1);
      } else if (action < 0.5) {
        undo.redo();
        at = Math.min(versions.length - 1, at + 1);
      } else {
        const position = random.below(doc.length + 1);
        const length = random.below(Math.min(8, doc.length - position) + 1);
        doc.transact(() => {
          if (random.chance(0.6)) doc.delete(position, length);
          doc.insert(Math.min(position, doc.length), random.pick(["a", "bc", "👍", "long text"]));
        });
        versions = [...versions.slice(0, ++at), doc.toString()];
      }
      expect(doc.toString(), `seed ${seed}, step ${step}`).toBe(versions[at]);
    }
    while (undo.canUndo) undo.undo();
    expect(doc.toString()).toBe("start 😀");
    const copy = new Doc();
    copy.apply(doc.encode());
    expect(copy.toString()).toBe(doc.toString());
  }
});

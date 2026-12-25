import { expect, test } from "vitest";
import { Doc, History, UndoManager } from "../crdt/index.ts";
import { dropFirst, takeFirst } from "../crdt/wire.ts";
import { Random } from "./random.ts";
import { Reference } from "./reference.ts";

const WORDS = ["a", "be", "sea", "\n", "hello ", "😀", "é", "👩‍💻", "long words here "];

interface Peer {
  doc: Doc;
  undo: UndoManager;
  /** Updates on their way to this peer. */
  inbox: Uint8Array[];
  /** Offline peers send and receive nothing. */
  online: boolean;
  /** What this peer has sent to the others. */
  sent: Map<number, number>;
}

/**
 * Several people edit at random over a bad network: updates arrive late, in any
 * order, sometimes twice and sometimes never, and people go offline for a while.
 */
function simulate(seed: number, peerCount: number, steps: number): Peer[] {
  const random = new Random(seed);
  const peers: Peer[] = Array.from({ length: peerCount }, () => {
    const doc = new Doc({ client: random.below(2 ** 31) });
    return { doc, undo: new UndoManager(doc, { pause: 0 }), inbox: [], online: true, sent: new Map() };
  });

  for (let step = 0; step < steps; step++) {
    const peer = random.pick(peers);
    const { doc } = peer;
    const action = random.next();
    if (action < 0.45) {
      // Often in the same few places, because that is where conflicts are.
      const at = random.chance(0.5) ? Math.min(doc.length, random.below(4)) : random.below(doc.length + 1);
      doc.insert(at, random.pick(WORDS));
    } else if (action < 0.62 && doc.length > 0) {
      const at = random.below(doc.length);
      doc.delete(at, 1 + random.below(Math.min(6, doc.length - at)));
    } else if (action < 0.68) {
      if (random.chance(0.6)) peer.undo.undo();
      else peer.undo.redo();
    } else if (action < 0.7) {
      peer.online = !peer.online;
    } else if (action < 0.85) {
      if (!peer.online) continue;
      const update = doc.encode(peer.sent);
      peer.sent = doc.state();
      for (const other of peers) {
        if (other === peer || random.chance(0.1)) continue;
        other.inbox.splice(random.below(other.inbox.length + 1), 0, update);
        if (random.chance(0.1)) other.inbox.push(update);
      }
    } else if (peer.online && peer.inbox.length > 0) {
      const [update] = peer.inbox.splice(random.below(peer.inbox.length), 1);
      doc.apply(update!);
    }
  }

  // Everyone is back. Two rounds in which each asks the next for what is missing.
  for (let round = 0; round < 2; round++) {
    for (const [i, peer] of peers.entries()) {
      for (const update of peer.inbox.splice(0)) peer.doc.apply(update);
      const next = peers[(i + 1) % peers.length]!;
      next.doc.apply(peer.doc.encode(next.doc.state()));
    }
  }
  return peers;
}

test("all copies end up with the same text", () => {
  for (let seed = 0; seed < 300; seed++) {
    const peers = simulate(seed, 2 + (seed % 4), 300);
    const text = peers[0]!.doc.toString();
    for (const { doc } of peers) {
      expect(doc.toString(), `seed ${seed}`).toBe(text);
      expect(doc.incomplete).toBe(false);
      expect(doc.length).toBe(text.length);
      expect(text.isWellFormed()).toBe(true);
    }
  }
});

test("the engine agrees with the algorithm as published", () => {
  for (let seed = 1000; seed < 1150; seed++) {
    for (const { doc } of simulate(seed, 3, 250)) {
      const reference = new Reference();
      for (const op of doc.missing(new Map())) reference.apply(op);
      expect(doc.toString(), `seed ${seed}`).toBe(reference.toString());
    }
  }
});

test("a copy built in one go equals one that saw every step", () => {
  for (let seed = 2000; seed < 2100; seed++) {
    const [{ doc }] = simulate(seed, 3, 250) as [Peer];
    const copy = new Doc();
    copy.apply(doc.encode());
    expect(copy.toString()).toBe(doc.toString());
    // Not only the text: the whole structure is the same.
    expect(copy.encode()).toEqual(doc.encode());
    expect(copy.blocks).toBe(doc.blocks);
  }
});

test("history shows every version the document went through", () => {
  for (let seed = 3000; seed < 3040; seed++) {
    const [{ doc }] = simulate(seed, 3, 200) as [Peer];
    const history = new History(doc);
    const replay = new Reference();
    let step = 0;
    let text = "";
    for (const op of doc.missing(new Map())) {
      for (let i = 0; i < op.len; i++) {
        replay.apply(takeFirst(dropFirst(op, i), 1));
        const next = replay.toString();
        if (next === text) continue; // someone else had deleted this already
        text = next;
        const { before, changed, after } = history.at(++step);
        expect(before + changed + after, `seed ${seed}, step ${step}`).toBe(text);
        if (op.kind === "insert") expect(changed).not.toBe("");
      }
    }
    expect(step).toBe(history.length);
    expect(history.at(0)).toEqual({ before: "", changed: "", after: "" });
  }
});

test("what one person types stays in order", () => {
  // Each peer writes numbered marks of its own at its own cursor and deletes nothing.
  for (let seed = 4000; seed < 4060; seed++) {
    const random = new Random(seed);
    const docs = Array.from({ length: 4 }, () => new Doc({ client: random.below(2 ** 31) }));
    const cursors = docs.map((doc) => doc.anchor(0, "after"));
    for (let step = 0; step < 400; step++) {
      const i = random.below(docs.length);
      const doc = docs[i]!;
      if (random.chance(0.7)) {
        const at = doc.resolve(cursors[i]!)!;
        const mark = String.fromCodePoint(0x4e00 + i * 1000 + step);
        doc.insert(at, mark);
        cursors[i] = doc.anchor(at + 1, "after");
      } else {
        const other = random.pick(docs);
        doc.apply(other.encode(doc.state()));
      }
    }
    for (const a of docs) for (const b of docs) a.apply(b.encode(a.state()));
    const text = docs[0]!.toString();
    for (const doc of docs) expect(doc.toString()).toBe(text);
    for (const i of docs.keys()) {
      const own = [...text].filter((char) => Math.floor((char.codePointAt(0)! - 0x4e00) / 1000) === i);
      expect(own, `seed ${seed}`).toEqual(own.toSorted());
    }
  }
});

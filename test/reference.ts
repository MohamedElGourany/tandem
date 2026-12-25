import type { Id, Op } from "../crdt/wire.ts";

/**
 * Fugue as the paper describes it, one node per character and no index at all.
 * Slow, but short enough to check by eye. The real engine must agree with it.
 */
interface Node {
  id: Id;
  char: string;
  deleted: boolean;
  left: Node[];
  right: Node[];
}

const key = (id: Id): string => `${id.client}:${id.clock}`;

export class Reference {
  private readonly root: Node = { id: { client: -1, clock: 0 }, char: "", deleted: true, left: [], right: [] };
  private readonly nodes = new Map<string, Node>();

  /** Operations must arrive after those they depend on, and only once. */
  apply(op: Op): void {
    if (op.kind === "delete") {
      for (let i = 0; i < op.len; i++) {
        const node = this.nodes.get(key({ client: op.target.client, clock: op.target.clock + i * op.step }));
        if (node) node.deleted = true;
      }
      return;
    }
    let parent = op.parent;
    let side = op.side;
    for (const [i, char] of [...op.text].entries()) {
      const node: Node = { id: { client: op.client, clock: op.clock + i }, char, deleted: false, left: [], right: [] };
      const siblings = (parent ? this.nodes.get(key(parent))! : this.root)[side];
      siblings.push(node);
      siblings.sort((a, b) => a.id.client - b.id.client || a.id.clock - b.id.clock);
      this.nodes.set(key(node.id), node);
      parent = node.id;
      side = "right";
    }
  }

  toString(): string {
    // An explicit stack, because typing makes this tree as deep as the text is long.
    let text = "";
    const stack: (Node | string)[] = [this.root];
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      if (typeof item === "string") text += item;
      else stack.push(...item.right.toReversed(), item.deleted ? "" : item.char, ...item.left.toReversed());
    }
    return text;
  }
}

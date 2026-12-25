/**
 * A sequence of items that finds things by position and positions of things,
 * both in O(log n). It is a B+ tree in which every node knows the total size of
 * what is below it, and every item knows the node it is in.
 */

export interface Item {
  /** How much space the item takes in the sequence. May be 0. */
  readonly size: number;
  node: Branch | null;
}

type Child = Item | Branch;

const MAX_CHILDREN = 32;

export class Branch implements Item {
  size = 0;
  node: Branch | null = null;
  readonly isLeaf: boolean;
  readonly children: Child[];

  constructor(isLeaf: boolean, children: Child[]) {
    this.isLeaf = isLeaf;
    this.children = children;
    for (const child of children) {
      child.node = this;
      this.size += child.size;
    }
  }
}

function addSize(from: Branch | null, delta: number): void {
  for (let node = from; node; node = node.node) node.size += delta;
}

export class Order<T extends Item> {
  private root = new Branch(true, []);

  /** The sum of all sizes. */
  get size(): number {
    return this.root.size;
  }

  private insertInto(node: Branch, index: number, child: Child): void {
    node.children.splice(index, 0, child);
    child.node = node;
    addSize(node, child.size);
    if (node.children.length <= MAX_CHILDREN) return;

    const right = new Branch(node.isLeaf, node.children.splice(MAX_CHILDREN / 2));
    if (node.node) {
      addSize(node, -right.size);
      this.insertInto(node.node, node.node.children.indexOf(node) + 1, right);
    } else {
      node.size -= right.size;
      this.root = new Branch(false, [node, right]);
    }
  }

  insertFirst(item: T): void {
    let node = this.root;
    while (!node.isLeaf) node = node.children[0] as Branch;
    this.insertInto(node, 0, item);
  }

  insertAfter(existing: T, item: T): void {
    const node = existing.node!;
    this.insertInto(node, node.children.indexOf(existing) + 1, item);
  }

  insertBefore(existing: T, item: T): void {
    const node = existing.node!;
    this.insertInto(node, node.children.indexOf(existing), item);
  }

  /**
   * Nodes are dropped when they become empty but not joined when they are only
   * sparse. The tree never gets deeper through this, so lookups stay fast.
   */
  remove(item: T): void {
    addSize(item.node, -item.size);
    let child: Child = item;
    let node = item.node!;
    for (;;) {
      node.children.splice(node.children.indexOf(child), 1);
      child.node = null;
      if (node.children.length > 0) return;
      if (!node.node) {
        this.root = new Branch(true, []);
        return;
      }
      child = node;
      node = node.node;
    }
  }

  /** Must be called after the size of an item has changed. */
  resized(item: T, delta: number): void {
    addSize(item.node, delta);
  }

  /** The total size of everything before the item. */
  positionOf(item: T): number {
    let position = 0;
    let child: Child = item;
    for (let node = child.node; node; node = node.node) {
      for (const sibling of node.children) {
        if (sibling === child) break;
        position += sibling.size;
      }
      child = node;
    }
    return position;
  }

  /** The item that covers `position`, and how far into the item that is. */
  at(position: number): { item: T; offset: number } {
    if (position < 0 || position >= this.size) throw new RangeError(`position ${position} is outside 0..${this.size}`);
    let node = this.root;
    let offset = position;
    for (;;) {
      let index = 0;
      while (offset >= node.children[index]!.size) offset -= node.children[index++]!.size;
      const child = node.children[index]!;
      if (node.isLeaf) return { item: child as T, offset };
      node = child as Branch;
    }
  }

  next(item: T): T | null {
    let child: Child = item;
    for (let node = child.node; node; node = node.node) {
      let sibling = node.children[node.children.indexOf(child) + 1];
      if (sibling) {
        for (let below = node; !below.isLeaf; ) {
          below = sibling as Branch;
          sibling = below.children[0]!;
        }
        return sibling as T;
      }
      child = node;
    }
    return null;
  }

  *[Symbol.iterator](): IterableIterator<T> {
    yield* walk(this.root) as Iterable<T>;
  }
}

function* walk(node: Branch): Iterable<Child> {
  if (node.isLeaf) yield* node.children;
  else for (const child of node.children) yield* walk(child as Branch);
}

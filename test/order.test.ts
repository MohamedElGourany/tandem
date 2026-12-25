import { expect, test } from "vitest";
import { Order, type Branch, type Item } from "../crdt/order.ts";
import { Random } from "./random.ts";

class Box implements Item {
  node: Branch | null = null;
  size: number;
  constructor(size: number) {
    this.size = size;
  }
}

test("agrees with a plain array through random changes", () => {
  const random = new Random(1);
  const order = new Order<Box>();
  const model = [new Box(3)];
  order.insertFirst(model[0]!);

  for (let step = 0; step < 6000; step++) {
    const index = random.below(model.length);
    const box = model[index]!;
    // Grow first, then shrink, so that nodes are both split and dropped.
    if (random.chance(step < 3000 ? 0.7 : 0.2) || model.length === 1) {
      const added = new Box(random.below(4));
      const after = random.chance(0.5);
      if (after) order.insertAfter(box, added);
      else order.insertBefore(box, added);
      model.splice(after ? index + 1 : index, 0, added);
    } else if (random.chance(0.7)) {
      order.remove(box);
      model.splice(index, 1);
    } else {
      const size = random.below(4);
      const delta = size - box.size;
      box.size = size;
      order.resized(box, delta);
    }

    if (step % 50 > 0) continue;
    const items = [...order];
    expect(items.length === model.length && items.every((item, i) => item === model[i])).toBe(true);
    let position = 0;
    for (const [i, item] of model.entries()) {
      expect(order.positionOf(item)).toBe(position);
      expect(order.next(item)).toBe(model[i + 1] ?? null);
      for (let offset = 0; offset < item.size; offset++) {
        const found = order.at(position + offset);
        expect(found.item).toBe(item);
        expect(found.offset).toBe(offset);
      }
      position += item.size;
    }
    expect(order.size).toBe(position);
    expect(() => order.at(position)).toThrow(RangeError);
  }
});

test("can be emptied and filled again", () => {
  const order = new Order<Box>();
  const boxes = Array.from({ length: 200 }, () => new Box(1));
  for (const box of boxes) order.insertFirst(box);
  for (const box of boxes) order.remove(box);
  expect(order.size).toBe(0);
  order.insertFirst(boxes[7]!);
  expect([...order]).toEqual([boxes[7]]);
});

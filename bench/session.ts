import { Random } from "../test/random.ts";

export interface Edit {
  at: number;
  remove: number;
  insert: string;
}

const LETTERS = "eeeeeeeeeeeetttttttttaaaaaaaaooooooooiiiiiiinnnnnnnsssssshhhhhhrrrrrrddddllllcccuuummmwwffggyyppbbvk";

/**
 * An invented writing session, one edit for each key press or paste. The person
 * types words, corrects typing mistakes with backspace, goes back to change earlier
 * sentences, and now and then deletes or pastes a passage.
 */
export function writingSession(edits: number, seed = 1): Edit[] {
  const random = new Random(seed);
  const session: Edit[] = [];
  let length = 0;
  let cursor = 0;
  let wordLeft = 5;
  let burst = 200;
  const word = (): string => Array.from({ length: 1 + random.below(9) }, () => LETTERS[random.below(100)]).join("");
  const push = (remove: number, insert: string): void => {
    session.push({ at: cursor, remove, insert });
    length += insert.length - remove;
    cursor += insert.length;
  };

  while (session.length < edits) {
    if (burst-- === 0) {
      burst = 20 + random.below(300);
      // Mostly go on at the end, sometimes return to something nearby or far away.
      const where = random.next();
      if (where < 0.5) cursor = length;
      else if (where < 0.85) cursor = Math.max(0, Math.min(length, cursor + random.below(2000) - 1000));
      else cursor = random.below(length + 1);
      if (random.chance(0.15)) push(Math.min(random.below(200), length - cursor), "");
      else if (random.chance(0.05)) push(0, Array.from({ length: 30 }, word).join(" "));
      continue;
    }
    if (cursor > 0 && random.chance(0.04)) {
      for (let n = Math.min(cursor, 1 + random.below(5)); n > 0; n--) {
        cursor--;
        push(1, "");
      }
    } else if (wordLeft-- > 0) {
      push(0, LETTERS[random.below(100)]!);
    } else {
      wordLeft = 1 + random.below(9);
      push(0, random.chance(0.01) ? "\n" : " ");
    }
  }
  return session.slice(0, edits);
}

/** Single letters at random places: the worst case for anything that works with runs. */
export function scattered(edits: number, seed = 1): Edit[] {
  const random = new Random(seed);
  return Array.from({ length: edits }, (_, i) => ({ at: random.below(i + 1), remove: 0, insert: LETTERS[random.below(100)]! }));
}

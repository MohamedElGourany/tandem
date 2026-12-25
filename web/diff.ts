import type { TextChange } from "../crdt/index.ts";

const isLowHalf = (text: string, at: number): boolean => (text.charCodeAt(at) & 0xfc00) === 0xdc00;

/**
 * The one replacement that turns `before` into `after`, or null if they are equal.
 *
 * Working from the text, and not from the kind of input event, covers everything a
 * browser can do to a text field: typing, paste, autocorrect, dictation, dragging.
 * `caret` is where the cursor is afterwards. It tells which "a" was typed in "aaaa".
 */
export function diff(before: string, after: string, caret = after.length): TextChange | null {
  if (before === after) return null;
  const shorter = Math.min(before.length, after.length);
  const matchEnd = (from: number, limit: number): number => {
    let same = from;
    while (same < limit && before.charCodeAt(before.length - 1 - same) === after.charCodeAt(after.length - 1 - same)) same++;
    return same;
  };

  // What follows the cursor is normally unchanged, so match that first.
  let suffix = matchEnd(0, Math.min(shorter, after.length - caret));
  let prefix = 0;
  while (prefix < shorter - suffix && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  suffix = matchEnd(suffix, shorter - prefix);

  // Two emoji can share one half. Never cut between the halves.
  if (isLowHalf(before, prefix) || isLowHalf(after, prefix)) prefix--;
  if (isLowHalf(before, before.length - suffix) || isLowHalf(after, after.length - suffix)) suffix--;
  prefix = Math.max(prefix, 0);
  suffix = Math.max(suffix, 0);
  return { at: prefix, removed: before.length - prefix - suffix, inserted: after.slice(prefix, after.length - suffix) };
}

/**
 * Where a position is after a change. Text inserted right at the position ends up
 * behind it, or in front of it with `push`.
 */
export function shift(position: number, { at, removed, inserted }: TextChange, push = false): number {
  if (position < at || (position === at && !push)) return position;
  if (position >= at + removed) return position + inserted.length - removed;
  return push ? at + inserted.length : at;
}

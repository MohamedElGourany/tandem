import type { Anchor } from "../crdt/index.ts";

/** What people tell each other about themselves while they have a document open. */
export interface Presence {
  name: string;
  /** An index into the list of colors in style.css. */
  color: number;
  /** The ends of the selection, or null if the person is not in the text. */
  selection: { anchor: Anchor; head: Anchor } | null;
}

export const COLORS = 8;
export const MAX_NAME = 32;

type WireAnchor = "start" | "end" | [client: number, clock: number, after: 0 | 1];

const toWire = (anchor: Anchor): WireAnchor =>
  typeof anchor === "string" ? anchor : [anchor.client, anchor.clock, anchor.side === "after" ? 1 : 0];

function fromWire(value: unknown): Anchor | null {
  if (value === "start" || value === "end") return value;
  if (!Array.isArray(value) || value.length !== 3 || !value.slice(0, 2).every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  const [client, clock, after] = value as [number, number, unknown];
  return { client, clock, side: after === 1 ? "after" : "before" };
}

/** Control and direction characters could make a name look like something else. */
export function cleanName(name: string): string {
  const visible = name.toWellFormed().replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  return [...visible].slice(0, MAX_NAME).join("");
}

export function encodePresence({ name, color, selection }: Presence): Uint8Array<ArrayBuffer> {
  const ends = selection && { anchor: toWire(selection.anchor), head: toWire(selection.head) };
  return new TextEncoder().encode(JSON.stringify({ name, color, ...ends }));
}

/** Reads what another browser sent, which can be anything. */
export function decodePresence(bytes: Uint8Array): Presence | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { name, color, anchor, head } = value as Record<string, unknown>;
  const ends = [fromWire(anchor), fromWire(head)] as const;
  return {
    name: (typeof name === "string" && cleanName(name)) || "Someone",
    color: Number.isSafeInteger(color) ? Math.abs(color as number) % COLORS : 0,
    selection: ends[0] && ends[1] && { anchor: ends[0], head: ends[1] },
  };
}

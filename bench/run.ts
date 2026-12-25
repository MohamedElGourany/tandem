/**
 * Compares Tandem with Yjs on invented editing sessions. Run it with `npm run bench`.
 * Every number is the median of several runs, each in a new process.
 */

import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import type { Result } from "./measure.ts";

const { values } = parseArgs({ options: { runs: { type: "string", default: "5" }, edits: { type: "string", default: "250000" } } });
const edits = Number(values.edits);
const script = new URL("measure.ts", import.meta.url).pathname;

const libraries = [
  ["tandem", "Tandem"],
  ["yjs", "Yjs"],
  ["yjs-v2", "Yjs, v2 encoding"],
  ["yjs-history", "Yjs, keeping deleted text"],
] as const;

function median(library: string, session: string, count: number): Result {
  const runs = Array.from({ length: Number(values.runs) }, () => {
    const output = execFileSync(process.execPath, ["--expose-gc", script, library, session, String(count)], { encoding: "utf8" });
    return JSON.parse(output) as Result;
  });
  const middle = (key: keyof Result): number => runs.map((run) => run[key]).sort((a, b) => a - b)[runs.length >> 1]!;
  return Object.fromEntries(Object.keys(runs[0]!).map((key) => [key, middle(key as keyof Result)])) as unknown as Result;
}

const kilobytes = (bytes: number): string => `${Math.round(bytes / 1000).toLocaleString("en")} kB`;
const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

console.log(`Node ${process.version}, ${cpus()[0]?.model}, median of ${values.runs} runs\n`);
for (const [session, title, count] of [
  ["writing", "One person writing", edits],
  ["scattered", "Single letters at random places", Math.round(edits / 2.5)],
] as const) {
  const results = libraries.map(([id, name]) => ({ name, ...median(id, session, count) }));
  console.log(`${title}: ${count.toLocaleString("en")} edits, ${results[0]!.length.toLocaleString("en")} characters at the end\n`);
  const row = (label: string, cell: (result: Result) => string): void => {
    console.log(`| ${label} | ${results.map(cell).join(" | ")} |`);
  };
  row("", (result) => (result as Result & { name: string }).name);
  console.log(`| --- |${" ---: |".repeat(results.length)}`);
  row("Edit and encode an update", (r) => `${((r.editMs / count) * 1000).toFixed(1)} µs`);
  row("Apply an update from someone else", (r) => `${((r.followMs / count) * 1000).toFixed(1)} µs`);
  row("Average update for one edit", (r) => `${(r.updateBytes / count).toFixed(1)} bytes`);
  row("Whole document, encoded", (r) => kilobytes(r.fileBytes));
  row("Loading it", (r) => `${r.loadMs.toFixed(0)} ms`);
  row("Memory after loading", (r) => megabytes(r.memoryLoaded));
  row("Memory after typing it all", (r) => megabytes(r.memoryAfterEditing));
  row("Catching up on 100 key presses", (r) => `${r.catchUpBytes.toLocaleString("en")} bytes`);
  console.log();
}

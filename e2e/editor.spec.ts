import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { newDocumentId } from "../web/link.ts";

const field = (page: Page) => page.getByLabel("Document text");
const status = (page: Page) => page.locator("#status");
const text = (page: Page): Promise<string> => field(page).inputValue();

/** Opens a document as a new person with a browser of their own. */
async function visit(browser: Browser, address: string, name: string): Promise<Page> {
  const context = await browser.newContext();
  await context.addInitScript((value) => localStorage.setItem("name", value), name);
  const page = await context.newPage();
  await page.goto(address);
  await expect(status(page)).toHaveText("Saved");
  return page;
}

async function pair(browser: Browser, start = ""): Promise<[Page, Page]> {
  const address = `/#${newDocumentId()}`;
  const ana = await visit(browser, address, "Ana");
  if (start) await field(ana).fill(start);
  await expect(status(ana)).toHaveText("Saved");
  const ben = await visit(browser, address, "Ben");
  await expect(field(ben)).toHaveValue(start);
  return [ana, ben];
}

/** Waits until both have the same text, with all that was typed, and returns it. */
async function agreed(a: Page, b: Page, length: number): Promise<string> {
  await expect(async () => {
    expect(await text(a)).toHaveLength(length);
    expect(await text(b)).toBe(await text(a));
  }).toPass({ timeout: 10_000 });
  return text(a);
}

const setCaret = (page: Page, start: number, end = start): Promise<void> =>
  field(page).evaluate((area: HTMLTextAreaElement, range) => {
    area.focus();
    area.setSelectionRange(...range);
  }, [start, end] as [number, number]);

const caret = (page: Page): Promise<[number, number]> =>
  field(page).evaluate((area: HTMLTextAreaElement) => [area.selectionStart, area.selectionEnd]);

test("two people write in the same document and see each other", async ({ browser }) => {
  const [ana, ben] = await pair(browser, "Hello world");
  await setCaret(ben, 5);
  await setCaret(ana, 11);
  await ana.keyboard.type(" and all");
  await expect(field(ben)).toHaveValue("Hello world and all");
  await ben.keyboard.type(", dear");
  await expect(field(ana)).toHaveValue("Hello, dear world and all");
  // Ana's cursor moved along with her text.
  await ana.keyboard.type("!");
  await expect(field(ben)).toHaveValue("Hello, dear world and all!");
  expect(await caret(ben)).toEqual([11, 11]);

  await expect(ana.getByRole("button", { name: "You and Ben" })).toBeVisible();
  await expect(ana.locator(".caret")).toHaveText("Ben");
  await ben.context().close();
  await expect(ana.getByRole("button", { name: "Just you" })).toBeVisible();
  await expect(ana.locator(".caret")).toHaveCount(0);
});

test("someone goes offline, reloads, keeps writing and comes back", async ({ browser }) => {
  const [ana, ben] = await pair(browser, "Shopping list\n\n");
  // The page can only open offline once its files are in the browser.
  await ben.evaluate(async () => void (await navigator.serviceWorker.ready));
  await ben.context().setOffline(true);
  await expect(status(ben)).toHaveText("Offline. Changes are kept on this device.");

  await setCaret(ben, 15);
  await ben.keyboard.type("apples from the market\n");
  await setCaret(ana, 15);
  await ana.keyboard.type("bread and butter\n");
  await expect(status(ana)).toHaveText("Saved");

  await ben.reload();
  await expect(field(ben)).toHaveValue("Shopping list\n\napples from the market\n");
  await setCaret(ben, 0, 8);
  await ben.keyboard.type("Grocery");
  await expect(field(ana)).toHaveValue("Shopping list\n\nbread and butter\n");

  await ben.context().setOffline(false);
  const merged = await agreed(ana, ben, "Grocery list\n\napples from the market\nbread and butter\n".length);
  expect(merged).toMatch(/^Grocery list\n\n/);
  expect(merged).toContain("apples from the market\n");
  expect(merged).toContain("bread and butter\n");
});

test("typing in the same place at the same time does not mix the letters", async ({ browser }) => {
  const [ana, ben] = await pair(browser, "()");
  await setCaret(ana, 1);
  await setCaret(ben, 1);
  await Promise.all([ana.keyboard.type("the first one", { delay: 15 }), ben.keyboard.type("the second one", { delay: 17 })]);
  const merged = await agreed(ana, ben, 29);
  expect(merged).toContain("the second one");
  expect(merged).toContain("the first one");
});

test("undo takes back only what this person did", async ({ browser }) => {
  const [ana, ben] = await pair(browser, "one three");
  await setCaret(ana, 4);
  await ana.keyboard.type("two ");
  await expect(field(ben)).toHaveValue("one two three");
  await setCaret(ben, 13);
  await ben.keyboard.type(" four");
  await expect(field(ana)).toHaveValue("one two three four");
  await ana.keyboard.press("ControlOrMeta+z");
  await expect(field(ben)).toHaveValue("one three four");
  expect(await caret(ana)).toEqual([4, 4]);
  await ana.getByRole("button", { name: "Redo" }).click();
  await expect(field(ben)).toHaveValue("one two three four");
});

test("paste, cut, emoji and replacing a selection", async ({ browser }) => {
  const [ana, ben] = await pair(browser, "aaaa 😀 end");
  await ana.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await setCaret(ana, 0, 2);
  await ana.keyboard.press("ControlOrMeta+x");
  await expect(field(ben)).toHaveValue("aa 😀 end");
  await setCaret(ana, 5);
  await ana.keyboard.press("ControlOrMeta+v");
  await expect(field(ben)).toHaveValue("aa 😀aa end");
  // The new emoji shares its first half with the old one.
  await setCaret(ana, 3, 5);
  await ana.keyboard.insertText("😁");
  await expect(field(ben)).toHaveValue("aa 😁aa end");
  await ana.evaluate(() => navigator.clipboard.writeText("line 1\r\nline 2\r\n"));
  await setCaret(ana, 0);
  await ana.keyboard.press("ControlOrMeta+v");
  await expect(field(ben)).toHaveValue("line 1\nline 2\naa 😁aa end");
  await expect(field(ana)).toHaveValue("line 1\nline 2\naa 😁aa end");
});

test("a change by someone else does not disturb an input method", async ({ browser }) => {
  const [ana, ben] = await pair(browser, "ab");
  const input = await ana.context().newCDPSession(ana);
  await setCaret(ana, 1);
  const compose = (value: string) =>
    input.send("Input.imeSetComposition", { text: value, selectionStart: value.length, selectionEnd: value.length });
  await compose("に");
  await compose("にほ");
  await setCaret(ben, 0);
  await ben.keyboard.type("BEN ");
  await expect(status(ben)).toHaveText("Saved");
  await ana.waitForTimeout(300);
  await compose("にほん");
  await expect(field(ana)).toHaveValue("aにほんb");
  await input.send("Input.insertText", { text: "日本" });
  for (const page of [ana, ben]) await expect(field(page)).toHaveValue("BEN a日本b");
  expect(await caret(ana)).toEqual([7, 7]);
});

test("the history can be played, and an earlier version brought back", async ({ browser }) => {
  const [ana, ben] = await pair(browser);
  await field(ana).click();
  await ana.keyboard.type("first");
  for (let i = 0; i < 5; i++) await ana.keyboard.press("Backspace");
  await ana.keyboard.type("second");
  await ana.getByRole("button", { name: "History" }).click();
  const slider = ana.getByLabel("Point in the history");
  const version = ana.getByLabel("Text at this point");
  await expect(slider).toHaveAttribute("aria-valuetext", "Change 16 of 16");
  await expect(version).toHaveText("second");
  await slider.fill("5");
  await expect(version).toHaveText("first");
  await slider.press("ArrowRight");
  await expect(version).toHaveText("firs");
  await slider.press("Home");
  await expect(version).toHaveText("");
  await ana.getByRole("button", { name: "Play" }).click();
  await expect(version).toHaveText("second");
  await slider.fill("5");
  await ana.getByRole("button", { name: "Restore this version" }).click();
  await expect(field(ben)).toHaveValue("first");
  await ana.getByRole("button", { name: "Undo" }).click();
  await expect(field(ben)).toHaveValue("second");
});

test("the copy behind the text has the same layout", async ({ browser }) => {
  const words = Array.from({ length: 900 }, (_, i) => "word ".repeat((i % 7) + 1) + "x".repeat(i % 90) + (i % 5 ? " " : "\n"));
  const [ana, ben] = await pair(browser, words.join(""));
  for (const width of [1280, 700.5, 390, 320]) {
    await ana.setViewportSize({ width: Math.ceil(width), height: 800 });
    await field(ana).evaluate((area, value) => (area.style.width = `${value}px`), width);
    const difference = () =>
      ana.evaluate(() => {
        const mirror = document.querySelector<HTMLElement>("#mirror")!;
        return document.querySelector("textarea")!.scrollHeight - mirror.offsetHeight;
      });
    await expect.poll(difference, `at ${width} px`).toBe(0);
  }

  expect(await ana.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  // What Ana reads stays in place when Ben writes above it.
  await field(ana).evaluate((area) => (area.scrollTop = 3000));
  await setCaret(ben, 0);
  await ben.keyboard.type("\n\n\n\n\n");
  await expect(status(ben)).toHaveText("Saved");
  await expect.poll(() => field(ana).evaluate((area) => Math.round(area.scrollTop - 3000 - 5 * 1.7 * 18))).toBe(0);
});

test("works on a phone and with the keyboard alone", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await page.goto("/");
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "New document" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("Plan for Sunday");
  await expect(status(page)).toHaveText("Saved");
  // Company makes the row of buttons longer.
  const others = [await visit(browser, page.url(), "Ana"), await visit(browser, page.url(), "Ben")];
  await expect(page.getByRole("button", { name: "3 people" })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
  for (const other of others) await other.context().close();

  await page.getByRole("button", { name: "Just you" }).click();
  await page.getByLabel("Your name").fill("Cleo");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Your name")).toBeHidden();
  await page.getByRole("button", { name: "History" }).click();
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "History" })).toBeFocused();

  await page.getByRole("link", { name: "Tandem" }).click();
  await expect(page.getByRole("link", { name: "Plan for Sunday" })).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Remove Plan for Sunday from this device" }).click();
  await expect(page.getByRole("heading", { name: "On this device" })).toBeHidden();
});

test("nothing is lost when the server is killed while someone types", async ({ browser }) => {
  const folder = mkdtempSync(join(tmpdir(), "tandem-"));
  const address = "127.0.0.1:9183";
  let server: ChildProcess;
  const start = async (): Promise<void> => {
    server = spawn("server/target/release/tandem-server", ["--listen", address, "--data", folder, "--web", "dist"]);
    await expect.poll(() => fetch(`http://${address}/health`).then((r) => r.ok, () => false)).toBe(true);
  };
  await start();
  try {
    const document = `http://${address}/#${newDocumentId()}`;
    const ana = await visit(browser, document, "Ana");
    await field(ana).click();
    const written = Array.from({ length: 40 }, (_, i) => `${i} `).join("");
    const typing = ana.keyboard.type(written, { delay: 25 });
    for (let i = 0; i < 3; i++) {
      await ana.waitForTimeout(600);
      server!.kill("SIGKILL");
      await ana.waitForTimeout(100);
      await start();
    }
    await typing;
    await expect(status(ana)).toHaveText("Saved", { timeout: 20_000 });
    const ben = await visit(browser, document, "Ben");
    await expect(field(ben)).toHaveValue(written);
  } finally {
    server!.kill();
  }
});

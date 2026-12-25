import "@fontsource-variable/literata/standard.css";
import "@fontsource-variable/schibsted-grotesk/index.css";
import "./style.css";
import { EditorView } from "./editor-view.ts";
import { element } from "./elements.ts";
import { documentInLink, newDocumentId } from "./link.ts";
import { Store } from "./store.ts";

/** null in browsers that store nothing, such as some private windows. */
const store = await Store.open().catch((error: unknown) => {
  console.error(error);
  return null;
});
let view: EditorView | null = null;

async function showHome(): Promise<void> {
  const documents = (await store?.list()) ?? [];
  element("recent").hidden = documents.length === 0;
  element("documents").replaceChildren(
    ...documents.map(({ id, title, opened }) => {
      const link = document.createElement("a");
      link.href = `#${id}`;
      link.textContent = title || "Untitled";
      const date = document.createElement("time");
      date.dateTime = new Date(opened).toISOString();
      date.textContent = new Date(opened).toLocaleDateString(undefined, { dateStyle: "medium" });
      const forget = document.createElement("button");
      forget.type = "button";
      forget.textContent = "Remove";
      forget.setAttribute("aria-label", `Remove ${title || "Untitled"} from this device`);
      forget.addEventListener("click", () => {
        const question = "Remove this document from this device? You can only open it again if you still have the link.";
        if (confirm(question)) void store?.forget(id).then(showHome);
      });
      const item = document.createElement("li");
      item.append(link, date, forget);
      return item;
    }),
  );
  document.title = "Tandem";
}

/** Shows what the address says. Runs one at a time, as opening and closing take a moment. */
async function route(): Promise<void> {
  await view?.close();
  view = null;
  const id = documentInLink(location.hash);
  if (id) {
    element("home").hidden = true;
    element("editor").hidden = false;
    element("status").textContent = "Opening…";
    view = await EditorView.open(id, store);
    view.focus();
    document.title = "Document – Tandem";
  } else {
    element("editor").hidden = true;
    element("home").hidden = false;
    await showHome();
  }
}

let routing = route();
window.addEventListener("hashchange", () => {
  routing = routing.catch(console.error).then(route);
});
element("new").addEventListener("click", () => {
  location.hash = newDocumentId();
});

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(console.error);
}

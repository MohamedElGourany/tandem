import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

/** Writes sw.js with the list of files that the page needs offline. */
function serviceWorker(): Plugin {
  return {
    name: "service-worker",
    apply: "build",
    generateBundle(_, bundle) {
      const files = ["/", "/icon.svg", ...Object.keys(bundle).filter((name) => name !== "index.html").map((name) => `/${name}`)];
      const hash = createHash("sha256");
      for (const item of Object.values(bundle)) hash.update(item.fileName).update(item.type === "chunk" ? item.code : item.source);
      const source = readFileSync(new URL("web/sw.js", import.meta.url), "utf8")
        .replace("__VERSION__", hash.digest("hex").slice(0, 12))
        .replace("__FILES__", JSON.stringify(files));
      this.emitFile({ type: "asset", fileName: "sw.js", source });
    },
  };
}

export default defineConfig({
  root: "web",
  // Data URLs would need an exception in the content security policy.
  build: { outDir: "../dist", emptyOutDir: true, target: "es2022", assetsInlineLimit: 0 },
  server: { port: 9181, proxy: { "/sync": { target: "ws://127.0.0.1:9180", ws: true } } },
  plugins: [serviceWorker()],
});

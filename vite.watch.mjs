import { build } from "vite";

// `npm run watch`: the extension and its pages, rebuilt on change.
for (const configFile of ["vite.config.mjs", "vite.webview.config.mjs"]) {
  await build({ configFile, mode: "development", build: { watch: {} } });
}

import { defineConfig } from "vite";

// The extension's own pages (webviews), one bundle for all: see
// src/v1/webpage.ts, which loads dist/webview/index.html.
export default defineConfig(({ mode }) => {
  const dev = mode === "development";
  return {
    root: "src/webview",
    // Relative URLs: the page's address is known only when it opens.
    base: "./",
    oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
    build: {
      target: "chrome140",
      outDir: "../../dist/webview",
      emptyOutDir: true,
      minify: !dev,
      sourcemap: dev,
    },
  };
});

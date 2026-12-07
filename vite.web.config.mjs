import { defineConfig } from "vite";
import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// The extension for VS Code for the Web (package.json `browser`): one
// CommonJS file for the web worker extension host, with everything but
// `vscode` bundled (a web extension cannot load node_modules), and the
// browser builds of vscode-languageclient and unkernel.
//
// unkernel finds its kernel next to its entry module, with
// `new URL("./unkernel.wasm", import.meta.url)`, evaluated at load. A
// CommonJS bundle has no import.meta, and vite's library mode would inline
// the 11 MB kernel as base64. The extension passes the kernel's bytes
// itself (src/v1/web/vm.ts), so here import.meta.url only has to evaluate:
// it is rewritten to a placeholder in unkernel's code, and the kernel is copied next to the
// bundle as a plain file.
const require = createRequire(import.meta.url);
const kernel = require.resolve("unkernel/unkernel.wasm");

function unkernel() {
  return {
    name: "heph-unkernel",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes(`${path.sep}node_modules${path.sep}unkernel${path.sep}`)) {
        return null;
      }
      // A placeholder base: the worker's own location can be a blob: URL,
      // which no relative URL resolves against. Nothing is fetched from it.
      return { code: code.replaceAll("import.meta.url", '"https://unkernel.invalid/"'), map: null };
    },
    writeBundle(options) {
      mkdirSync(options.dir, { recursive: true });
      copyFileSync(kernel, path.join(options.dir, "unkernel.wasm"));
    },
  };
}

// `--mode test`: the web test suite (src/test/web, run by its runTest.mjs)
// instead of the extension.
export default defineConfig(({ mode }) => {
  const dev = mode === "development";
  const test = mode === "test";
  return {
    plugins: test ? [] : [unkernel()],
    resolve: {
      // The browser builds: vscode-languageclient's `browser` field, unkernel's
      // default (web) export.
      mainFields: ["browser", "module", "main"],
      conditions: ["browser", "import", "module", "default"],
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
    },
    build: {
      target: "es2022",
      outDir: test ? "dist/web-test" : "dist/web",
      emptyOutDir: true,
      // Unminified: vscode-languageclient's CommonJS exports do not survive
      // the minifier (see vite.config.mjs).
      minify: false,
      sourcemap: dev,
      lib: {
        entry: test ? "src/test/web/index.ts" : "src/extension.web.ts",
        formats: ["cjs"],
        fileName: () => (test ? "index.js" : "extension.js"),
      },
      rollupOptions: {
        external: ["vscode"],
        output: { codeSplitting: false },
      },
    },
  };
});

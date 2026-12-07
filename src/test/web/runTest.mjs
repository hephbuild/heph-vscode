/* global process, console, fetch */
// Runs the web test suite (src/test/web) in VS Code for the Web, in
// Playwright's Chromium, against a real heph in the extension's VM:
//
//   npm run test-web
//
// Bundles the extension and the suite, writes a workspace (a .hephconfig
// pinning HEPH_TEST_PIN, a profile, BUILD files) and opens VS Code on it with
// the Red Hat YAML extension installed. The VM downloads its image and heph
// on each run. heph's release assets come through a CORS proxy this script
// serves on localhost (heph.web.assetProxy in the workspace settings): the
// extension host runs on an origin of its own (http://v--<hash>.localhost:3000),
// which the playground's proxy does not admit.
import { runTests } from "@vscode/test-web";
import http from "node:http";
import { Readable } from "node:stream";
import { build } from "vite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const pin = process.env.HEPH_TEST_PIN ?? "v1.0.0-alpha-build.733.3762+gb2701165";

await build({ configFile: path.join(root, "vite.web.config.mjs"), logLevel: "warn" });
await build({ configFile: path.join(root, "vite.web.config.mjs"), mode: "test", logLevel: "warn" });

// GET /?<github release asset url> -> the asset, with CORS headers.
const ASSETS = "https://github.com/hephbuild/heph-artifacts-v1/releases/download/";
const proxy = http.createServer(async (req, res) => {
  const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "content-length" };
  const target = decodeURIComponent((req.url ?? "").replace(/^\/\?/, ""));
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors).end();
    return;
  }
  if (!target.startsWith(ASSETS)) {
    res.writeHead(403, cors).end("not a heph release asset\n");
    return;
  }
  try {
    const upstream = await fetch(target);
    const headers = { ...cors, "content-type": "application/octet-stream" };
    const length = upstream.headers.get("content-length");
    if (length) {
      headers["content-length"] = length;
    }
    res.writeHead(upstream.status, headers);
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    res.writeHead(502, cors).end(`${err}\n`);
  }
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://localhost:${proxy.address().port}/?`;

const ws = await fs.mkdtemp(path.join(os.tmpdir(), "heph-web-test-"));
const files = {
  ".hephconfig": `version: ${pin}\nplugins:\n  - builtin: buildfile\n  - builtin: bash\n  - builtin: exec\n`,
  "ci.hephconfig": "",
  ".vscode/settings.json": JSON.stringify({ "heph.web.assetProxy": proxyUrl }, null, 2),
  BUILD: `greeting = target(
    name = "greeting",
    driver = "bash",
    run = "echo 'hello world' > $OUT",
    out = "greeting.txt",
)

target(
    name = "shout",
    driver = "bash",
    deps = {"msg": greeting},
    run = "tr a-z A-Z < $SRC_MSG > $OUT",
    out = "shout.txt",
)
`,
  "pkg/BUILD": `target(
    name = "lib",
    driver = "bash",
    run = "echo lib > $OUT",
    out = "lib.txt",
)
`,
};
for (const [name, content] of Object.entries(files)) {
  await fs.mkdir(path.dirname(path.join(ws, name)), { recursive: true });
  await fs.writeFile(path.join(ws, name), content);
}

try {
  await runTests({
    browserType: "chromium",
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, "dist/web-test/index.js"),
    folderPath: ws,
    extensionIds: [{ id: "redhat.vscode-yaml" }],
    headless: process.env.HEPH_TEST_HEADED ? false : true,
    testRunnerDataDir: path.join(root, ".vscode-test-web"),
    printServerLog: !!process.env.HEPH_TEST_VERBOSE,
  });
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  proxy.close();
  await fs.rm(ws, { recursive: true, force: true });
}

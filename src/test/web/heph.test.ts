/// <reference types="mocha" />
import * as vscode from "vscode";

// Node's assert is not in a web worker.
const assert = {
  ok(value: unknown, message: string): void {
    if (!value) {
      throw new Error(message);
    }
  },
  strictEqual<T>(actual: T, expected: T): void {
    if (actual !== expected) {
      throw new Error(`expected ${String(expected)}, got ${String(actual)}`);
    }
  },
};

// The extension in VS Code for the Web, against a real heph in the VM, on
// the workspace runTest.mjs writes (a pinned .hephconfig, a profile, BUILD
// files). The first start downloads the VM image and heph through the
// network, so the timeouts are generous.

const BOOT_MS = 8 * 60_000;

async function poll<T>(
  get: () => Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs: number
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await get();
  while (!ok(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    value = await get();
  }
  return value;
}

function names(symbols: vscode.DocumentSymbol[] | undefined): string[] {
  return (symbols ?? []).flatMap((s) => [s.name, ...names(s.children)]);
}

suite("heph in the browser VM", function () {
  this.timeout(BOOT_MS + 60_000);

  const root = () => vscode.workspace.workspaceFolders![0].uri;

  // Activated here rather than by `workspaceContains:.hephconfig`: in the
  // test web host, the workspace's file system provider registers after the
  // activation check ran. Rejects with the activation error, if any.
  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension("hephbuild.heph");
    assert.ok(ext, "the extension is not installed");
    await ext!.activate();
  });

  test("the language server lists a BUILD file's targets", async () => {
    const uri = vscode.Uri.joinPath(root(), "BUILD");
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));

    const found = await poll(
      async () =>
        names(
          await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
            "vscode.executeDocumentSymbolProvider",
            uri
          )
        ),
      (n) => n.includes("//:shout"),
      BOOT_MS
    );
    for (const addr of ["//:greeting", "//:shout"]) {
      assert.ok(found.includes(addr), `expected ${addr} in [${found.join(", ")}]`);
    }
  });

  test("a BUILD file in a subdirectory gets its package's addresses", async () => {
    const uri = vscode.Uri.joinPath(root(), "pkg", "BUILD");
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    const found = await poll(
      async () =>
        names(
          await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
            "vscode.executeDocumentSymbolProvider",
            uri
          )
        ),
      (n) => n.includes("//pkg:lib"),
      60_000
    );
    assert.ok(found.includes("//pkg:lib"), `expected //pkg:lib in [${found.join(", ")}]`);
  });

  test("a config profile completes keys from heph tool config-schema", async () => {
    const uri = vscode.Uri.joinPath(root(), "ci.hephconfig");
    const doc = await vscode.workspace.openTextDocument(uri);
    assert.strictEqual(doc.languageId, "yaml");
    await vscode.window.showTextDocument(doc);

    const keys = ["plugins", "version"];
    const labels = await poll(
      async () => {
        const list = await vscode.commands.executeCommand<vscode.CompletionList>(
          "vscode.executeCompletionItemProvider",
          uri,
          new vscode.Position(0, 0)
        );
        return list.items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
      },
      (l) => keys.every((k) => l.includes(k)),
      120_000
    );
    for (const key of keys) {
      assert.ok(labels.includes(key), `expected completion "${key}", got [${labels.join(", ")}]`);
    }
  });
});

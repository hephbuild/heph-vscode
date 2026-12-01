import * as vscode from "vscode";
import {
  ActionRow,
  FileActions,
  Runnable,
  SymbolAction,
  debugCounterpart,
  runnableOf,
  showsFileButton,
  showsSymbolButtons,
} from "./actions";
import { FileActionsStore } from "./fileactions";
import { ActionRunner } from "./runner";

// The Test Explorer: the `test` rows of each file heph has answered for (the
// open files), one item per row with its symbols as children at their line.
// Pass or fail is the run's exit code; there is no per-test result parsing.
//
// The ranges also give VS Code's own test UI: a gutter icon on each symbol's
// line, and "Test: Run Test at Cursor" / "Run Tests in Current File" (no
// scrolling to a lens). A symbol's range runs to the line before the next
// symbol, so the cursor anywhere in a test function finds it.

interface ItemData {
  uri: vscode.Uri;
  row: ActionRow;
  symbol?: SymbolAction;
}

export class HephTests implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController("heph", "heph");
  private readonly data = new WeakMap<vscode.TestItem, ItemData>();
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly store: FileActionsStore,
    private readonly runner: ActionRunner
  ) {
    this.controller.createRunProfile(
      "Run",
      vscode.TestRunProfileKind.Run,
      (req, token) => this.run(req, token, false),
      true
    );
    this.controller.createRunProfile(
      "Debug",
      vscode.TestRunProfileKind.Debug,
      (req, token) => this.run(req, token, true),
      true
    );
    this.controller.refreshHandler = () => {
      this.store.invalidate();
      this.resolveOpen();
    };
    this.controller.resolveHandler = async (item) => {
      if (!item) {
        this.resolveOpen();
      }
    };
    this.disposables = [
      this.controller,
      store.onDidResolve(({ uri, actions }) => {
        // A failed request keeps what was there.
        if (actions) {
          this.update(uri, actions);
        }
      }),
      // Visible editors are asked for by the title buttons (actionui.ts),
      // and saves invalidate: both reach `onDidResolve`.
    ];
  }

  // The files open in tabs. Not every open document: other extensions open
  // documents nobody looks at (references, search), each a heph request.
  private resolveOpen(): void {
    const tabs = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText) {
          tabs.add(tab.input.uri.toString());
        }
      }
    }
    for (const doc of vscode.workspace.textDocuments) {
      if (tabs.has(doc.uri.toString())) {
        void this.store.get(doc, { auto: true }).catch(() => undefined);
      }
    }
  }

  private update(uri: vscode.Uri, fa: FileActions): void {
    const fileId = uri.toString();
    const rows = fa.rows.filter((r) => r.action === "test");
    if (!rows.length) {
      this.controller.items.delete(fileId);
      return;
    }
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === fileId);
    const lastLine = doc ? doc.lineCount - 1 : undefined;

    let file = this.controller.items.get(fileId);
    if (!file) {
      file = this.controller.createTestItem(fileId, vscode.workspace.asRelativePath(uri), uri);
      this.controller.items.add(file);
    }

    const rowItems: vscode.TestItem[] = [];
    const seen = new Map<string, number>();
    for (const row of rows) {
      // Unique among siblings is enough: VS Code joins IDs along the tree.
      const base = `${row.addr} ${row.label}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const item = this.controller.createTestItem(n ? `${base} #${n}` : base, row.label, uri);
      item.description = row.addr;
      item.range = new vscode.Range(0, 0, lastLine ?? 0, 0);
      this.data.set(item, { uri, row });

      if (showsSymbolButtons(row)) {
        const symbols = [...row.symbols].sort((a, b) => a.line - b.line);
        item.children.replace(
          symbols.map((symbol, i) => {
            const child = this.controller.createTestItem(
              `${symbol.name}:${symbol.line}`,
              symbol.name,
              uri
            );
            child.description = symbol.label;
            const next = symbols[i + 1]?.line;
            const end = Math.max(symbol.line, next !== undefined ? next - 1 : lastLine ?? symbol.line);
            child.range = new vscode.Range(symbol.line, 0, end, 0);
            this.data.set(child, { uri, row, symbol });
            return child;
          })
        );
      }
      rowItems.push(item);
    }
    file.children.replace(rowItems);
  }

  private runnableFor(item: vscode.TestItem, debug: boolean): Runnable | undefined {
    const d = this.data.get(item);
    if (!d) {
      return undefined;
    }
    if (!debug) {
      return runnableOf(d.row, d.symbol);
    }
    const fa = this.store.peek(d.uri);
    return fa ? debugCounterpart(fa, d.symbol?.name) : undefined;
  }

  // What a request runs: a file runs each of its rows; a row whose scope
  // has no file-level button runs each of its symbols.
  private leaves(req: vscode.TestRunRequest): vscode.TestItem[] {
    const excluded = new Set(req.exclude ?? []);
    const out: vscode.TestItem[] = [];
    const visit = (item: vscode.TestItem) => {
      if (excluded.has(item)) {
        return;
      }
      const d = this.data.get(item);
      if (d && (d.symbol || showsFileButton(d.row))) {
        out.push(item);
        return;
      }
      item.children.forEach(visit);
    };
    if (req.include) {
      req.include.forEach(visit);
    } else {
      this.controller.items.forEach(visit);
    }
    return out;
  }

  private async run(req: vscode.TestRunRequest, token: vscode.CancellationToken, debug: boolean): Promise<void> {
    const run = this.controller.createTestRun(req);
    const items = this.leaves(req);
    for (const item of items) {
      run.enqueued(item);
    }
    try {
      for (const item of items) {
        if (token.isCancellationRequested) {
          run.skipped(item);
          continue;
        }
        const r = this.runnableFor(item, debug);
        if (!r) {
          run.errored(
            item,
            new vscode.TestMessage(debug ? "heph: this file has no debug action for this test" : "heph: nothing to run")
          );
          continue;
        }
        run.started(item);
        const start = Date.now();
        const code = await this.runner.run(r, item.uri ? vscode.workspace.getWorkspaceFolder(item.uri) : undefined, token);
        const duration = Date.now() - start;
        if (code === 0) {
          run.passed(item, duration);
        } else if (code === undefined) {
          run.skipped(item);
        } else {
          run.failed(item, new vscode.TestMessage(`${r.label} exited with code ${code}; see its terminal.`), duration);
        }
      }
    } finally {
      run.end();
    }
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

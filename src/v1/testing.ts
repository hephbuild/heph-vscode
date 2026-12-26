import * as vscode from "vscode";
import { FileTargets, Row, TestNode, debugCounterpart, testTree } from "./rows";
import { FileTargetsStore } from "./filetargets";
import { RowRunner } from "./runner";
import type { InspectRows } from "./runui";
import { trackFeature } from "../telemetry";

// The Test Explorer: the rows of each file heph has answered for (the open
// files), built by `testTree`: file rows as items, symbol rows grouped by
// target with one child per symbol on its range. Pass or fail is the run's
// exit code; there is no per-test result parsing. The Debug profile runs the
// debug row at the same place.
//
// A row carries no "this is a test" kind, so every non-debug row is an item,
// and Run All is declined (`declinesRunAll`): it would start programs too.
//
// The ranges also give VS Code's own test UI: a gutter icon on each symbol's
// line, and "Test: Run Test at Cursor" / "Run Tests in Current File".

// An item's context menu, and its gutter icon's: inspect its target.
export const INSPECT_TEST = "heph.v1.actions.inspectTest";

// "Run All" (no `include`) starts nothing; a run of chosen items (a file, a
// test, "Run Tests in Current File", "Run Test at Cursor") does.
export function declinesRunAll(req: { include?: readonly unknown[] }): boolean {
  return req.include === undefined;
}

interface ItemData {
  uri: vscode.Uri;
  row: Row;
}

export class HephTests implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController("heph", "heph");
  private readonly data = new WeakMap<vscode.TestItem, ItemData>();
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly store: FileTargetsStore,
    private readonly runner: RowRunner,
    inspectRows: InspectRows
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
      vscode.commands.registerCommand(INSPECT_TEST, async (item?: vscode.TestItem) => {
        const rows = item ? this.leaves([item]).flatMap((i) => this.data.get(i)?.row ?? []) : [];
        if (item?.uri && rows.length) {
          await inspectRows(rows, item.uri, "test_explorer");
        }
      }),
      store.onDidResolve(({ uri, targets }) => {
        // A failed request keeps what was there.
        if (targets) {
          this.update(uri, targets);
        }
      }),
      store.onDidClear(() => {
        this.controller.items.replace([]);
        this.resolveOpen();
      }),
      // Visible editors are asked for by the title buttons (runui.ts), and
      // refreshes invalidate: both reach `onDidResolve`.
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

  private update(uri: vscode.Uri, ft: FileTargets): void {
    const fileId = uri.toString();
    const nodes = testTree(ft);
    if (!nodes.length) {
      this.controller.items.delete(fileId);
      return;
    }
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === fileId);
    const lastLine = doc ? doc.lineCount - 1 : 0;

    let file = this.controller.items.get(fileId);
    if (!file) {
      file = this.controller.createTestItem(fileId, vscode.workspace.asRelativePath(uri), uri);
      this.controller.items.add(file);
    }
    const item = (n: TestNode): vscode.TestItem => {
      const it = this.controller.createTestItem(n.id, n.label, uri);
      it.description = n.description;
      it.range = n.lines
        ? new vscode.Range(n.lines.start, 0, Math.min(n.lines.end, Math.max(lastLine, n.lines.start)), 0)
        : new vscode.Range(0, 0, lastLine, 0);
      if (n.row) {
        this.data.set(it, { uri, row: n.row });
      }
      it.children.replace(n.children.map(item));
      return it;
    };
    file.children.replace(nodes.map(item));
  }

  private rowFor(item: vscode.TestItem, debug: boolean): Row | undefined {
    const d = this.data.get(item);
    if (!d) {
      return undefined;
    }
    if (!debug) {
      return d.row;
    }
    const ft = this.store.peek(d.uri);
    return ft ? debugCounterpart(ft.rows, d.row) : undefined;
  }

  // Every item with a row under `include`.
  private leaves(include: readonly vscode.TestItem[], exclude: readonly vscode.TestItem[] = []): vscode.TestItem[] {
    const excluded = new Set(exclude);
    const out: vscode.TestItem[] = [];
    const visit = (item: vscode.TestItem) => {
      if (excluded.has(item)) {
        return;
      }
      if (this.data.has(item)) {
        out.push(item);
        return;
      }
      item.children.forEach(visit);
    };
    include.forEach(visit);
    return out;
  }

  private async run(req: vscode.TestRunRequest, token: vscode.CancellationToken, debug: boolean): Promise<void> {
    if (declinesRunAll(req)) {
      trackFeature("run_all_declined", "test_explorer");
      // A row carries no test/run kind, so "everything" would start program
      // rows (a dev server) too. VS Code offers no way to hide Run All.
      void vscode.window.showInformationMessage(
        "heph: Run All is off. Run a file or a test from its item in the Test Explorer, or from its lens."
      );
      this.controller.createTestRun(req).end();
      return;
    }
    const run = this.controller.createTestRun(req);
    const items = this.leaves(req.include ?? [], req.exclude);
    trackFeature(debug ? "debug" : "run", "test_explorer", { items: items.length });
    for (const item of items) {
      run.enqueued(item);
    }
    try {
      for (const item of items) {
        if (token.isCancellationRequested) {
          run.skipped(item);
          continue;
        }
        const row = this.rowFor(item, debug);
        if (!row) {
          run.errored(
            item,
            new vscode.TestMessage(debug ? "heph: nothing in this file debugs this" : "heph: nothing to run")
          );
          continue;
        }
        run.started(item);
        const start = Date.now();
        const code = await this.runner.run(row, token);
        const duration = Date.now() - start;
        if (code === 0) {
          run.passed(item, duration);
        } else if (code === undefined) {
          run.skipped(item);
        } else {
          run.failed(item, new vscode.TestMessage(`${row.title} exited with code ${code}; see its terminal.`), duration);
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

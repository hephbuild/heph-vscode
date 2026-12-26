import * as vscode from "vscode";
import { FileTargets, Row, commandLine, isDebugRow, lensTitle, parseRow, rowLines, rowsAtLine, runKey, skippedNote } from "./rows";
import { FileTargetsStore } from "./filetargets";
import { RUN_COMMAND } from "./lsp";
import { RowRunner } from "./runner";
import { menuOrCommand, trackFeature } from "../telemetry";

// The buttons. The language server's lenses carry `heph.run` with a row as
// its argument; the rest reach the same rows without scrolling to a lens:
//
// - The editor title's Run menu (top right, always in view): "heph: run…"
//   and "heph: debug…" pick among the file's rows, those at the cursor
//   first; "rerun last" repeats the last click from anywhere.
// - The editor context menu: "heph: run at cursor…" for the code the cursor
//   is in, and "heph: inspect attached target…" for what heph knows of it.
//
// The Test Explorer (testing.ts) adds VS Code's own gutter icons, "Run Test
// at Cursor" and "Run Tests in Current File".

export const RUN_FILE = "heph.v1.actions.run";
export const DEBUG_FILE = "heph.v1.actions.debug";
export const AT_CURSOR = "heph.v1.actions.atCursor";
export const INSPECT = "heph.v1.actions.inspect";
export const RERUN = "heph.v1.actions.rerun";

// The `resourcePath`s whose last rows have run or debug buttons, for the
// editor title menu's `when` clauses (`resourcePath in …`), so the buttons
// show per editor, split editors included.
const RUN_PATHS = "heph.v1.actions.runPaths";
const DEBUG_PATHS = "heph.v1.actions.debugPaths";

// Opens the inspect view on the rows' target, or a picker of several.
export type InspectRows = (rows: Row[], uri: vscode.Uri, from: string) => Promise<void>;

const INSPECT_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("info"),
  tooltip: "Inspect target",
};

interface RowItem extends vscode.QuickPickItem {
  row: Row;
}

export class RunCommands implements vscode.Disposable {
  // The last row picked per file, offered first next time.
  private readonly lastPicked = new Map<string, string>();
  private readonly runPaths = new Set<string>();
  private readonly debugPaths = new Set<string>();
  private readonly disposables: vscode.Disposable[];
  private refreshTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: FileTargetsStore,
    private readonly runner: RowRunner,
    private readonly inspectRows: InspectRows,
    private readonly reportFailure: (message: string, err: unknown) => Promise<void>
  ) {
    this.disposables = [
      vscode.commands.registerCommand(RUN_COMMAND, (row: unknown) => this.runArg(row)),
      vscode.commands.registerCommand(RUN_FILE, (uri?: vscode.Uri) => {
        trackFeature("run", menuOrCommand(uri, "editor_title"));
        return this.pickAndRun(uri, false);
      }),
      vscode.commands.registerCommand(DEBUG_FILE, (uri?: vscode.Uri) => {
        trackFeature("debug", menuOrCommand(uri, "editor_title"));
        return this.pickAndRun(uri, true);
      }),
      vscode.commands.registerCommand(AT_CURSOR, (uri?: vscode.Uri) => {
        trackFeature("run_at_cursor", menuOrCommand(uri, "editor_menu"));
        return this.atCursor();
      }),
      vscode.commands.registerCommand(INSPECT, (uri?: vscode.Uri) =>
        this.inspectAttached(uri, menuOrCommand(uri, "editor_menu"))
      ),
      vscode.commands.registerCommand(RERUN, (uri?: vscode.Uri) => {
        trackFeature("rerun", menuOrCommand(uri, "editor_title"));
        return this.runner.rerunLast();
      }),
      store.onDidResolve(({ uri, targets }) => this.track(uri, targets)),
      // Ask for what is on screen: the title buttons need rows, and after an
      // invalidation.
      vscode.window.onDidChangeVisibleTextEditors(() => this.refreshVisible()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (vscode.window.visibleTextEditors.some((ed) => ed.document === e.document)) {
          this.scheduleRefresh();
        }
      }),
      store.onDidInvalidate(() => this.scheduleRefresh()),
      store.onDidClear(() => {
        this.runPaths.clear();
        this.debugPaths.clear();
        this.setPaths();
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.track(doc.uri, undefined)),
    ];
    this.refreshVisible();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => this.refreshVisible(), 500);
  }

  private refreshVisible(): void {
    for (const ed of vscode.window.visibleTextEditors) {
      void this.store.get(ed.document, { auto: true }).catch(() => undefined);
    }
  }

  private track(uri: vscode.Uri, targets: FileTargets | undefined): void {
    if (uri.scheme !== "file") {
      return;
    }
    const p = uri.fsPath;
    const before = this.runPaths.has(p) + "," + this.debugPaths.has(p);
    const rows = targets?.rows ?? [];
    const set = (paths: Set<string>, on: boolean) => (on ? paths.add(p) : paths.delete(p));
    set(this.runPaths, rows.some((r) => !isDebugRow(r)));
    set(this.debugPaths, rows.some((r) => isDebugRow(r)));
    if (before !== this.runPaths.has(p) + "," + this.debugPaths.has(p)) {
      this.setPaths();
    }
  }

  private setPaths(): void {
    void vscode.commands.executeCommand("setContext", RUN_PATHS, [...this.runPaths]);
    void vscode.commands.executeCommand("setContext", DEBUG_PATHS, [...this.debugPaths]);
  }

  // `heph.run`: a lens click, with the row as its one argument.
  private runArg(arg: unknown): Promise<number | undefined> {
    const row = parseRow(arg);
    if (!row) {
      void vscode.window.showErrorMessage("heph: this button's row is not one this extension can run; is it up to date?");
      return Promise.resolve(undefined);
    }
    trackFeature(isDebugRow(row) ? "debug" : "run", "lens");
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri) {
      this.lastPicked.set(uri.toString(), runKey(row));
    }
    return this.runner.run(row);
  }

  private async document(uri?: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    uri = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showErrorMessage("heph: open a file to use what is attached to it.");
      return undefined;
    }
    const key = uri.toString();
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key) ?? vscode.workspace.openTextDocument(uri);
  }

  // Explicit: asked even while automatic requests are paused.
  private async targetsOf(doc: vscode.TextDocument): Promise<FileTargets | undefined> {
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "heph: listing attached targets" },
        () => this.store.get(doc, { auto: false })
      );
    } catch (err) {
      await this.reportFailure("heph: failed to list the targets attached to the file", err);
      return undefined;
    }
  }

  private cursorLine(doc: vscode.TextDocument): number | undefined {
    const ed = vscode.window.activeTextEditor;
    return ed?.document === doc ? ed.selection.active.line : undefined;
  }

  // The title buttons: one row runs at once; several open a picker with the
  // rows at the cursor and the last one picked first.
  private async pickAndRun(uri: vscode.Uri | undefined, debug: boolean): Promise<number | undefined> {
    const doc = await this.document(uri);
    if (!doc) {
      return undefined;
    }
    const ft = await this.targetsOf(doc);
    if (!ft) {
      return undefined;
    }
    const rows = ft.rows.filter((r) => isDebugRow(r) === debug);
    if (!rows.length) {
      void vscode.window.showInformationMessage(
        `heph: nothing to ${debug ? "debug" : "run"} in ${vscode.workspace.asRelativePath(doc.uri)}${skippedNote(ft)}.`
      );
      return undefined;
    }
    if (rows.length === 1) {
      return this.runRow(rows[0], doc.uri);
    }
    return this.pickFrom(rows, doc.uri, this.cursorLine(doc));
  }

  private async atCursor(): Promise<number | undefined> {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
      void vscode.window.showErrorMessage("heph: open a file to run what is at the cursor.");
      return undefined;
    }
    const ft = await this.targetsOf(ed.document);
    if (!ft) {
      return undefined;
    }
    const here = rowsAtLine(ft.rows, ed.selection.active.line);
    if (!here.length) {
      void vscode.window.showInformationMessage("heph: nothing attached to the code at the cursor.");
      return undefined;
    }
    return here.length === 1 ? this.runRow(here[0], ed.document.uri) : this.pickFrom(here, ed.document.uri);
  }

  // What is at the cursor or, when nothing is, in the whole file.
  private async inspectAttached(uri: vscode.Uri | undefined, from: string): Promise<void> {
    const doc = await this.document(uri);
    const ft = doc && (await this.targetsOf(doc));
    if (!ft) {
      return;
    }
    const line = this.cursorLine(doc);
    const here = line === undefined ? [] : rowsAtLine(ft.rows, line);
    const rows = here.length ? here : ft.rows;
    if (!rows.length) {
      void vscode.window.showInformationMessage(
        `heph: nothing attached to ${vscode.workspace.asRelativePath(doc.uri)}${skippedNote(ft)}.`
      );
      return;
    }
    await this.inspectRows(rows, doc.uri, from);
  }

  private runRow(row: Row, uri: vscode.Uri | undefined): Promise<number | undefined> {
    if (uri) {
      this.lastPicked.set(uri.toString(), runKey(row));
    }
    return this.runner.run(row);
  }

  private async pickFrom(rows: Row[], uri: vscode.Uri | undefined, cursorLine?: number): Promise<number | undefined> {
    const atCursor = new Set(cursorLine === undefined ? [] : rowsAtLine(rows, cursorLine));
    const fileLevel = rows.filter((r) => !rowLines(r));
    const placed = rows.filter((r) => rowLines(r) && !atCursor.has(r));
    const item = (r: Row, note?: string): RowItem => ({
      label: r.at.symbol ? `${lensTitle(r)} ${r.at.symbol}` : lensTitle(r),
      description: note ? `${r.addr} · ${note}` : r.addr,
      detail: commandLine(r.argv),
      buttons: uri ? [INSPECT_BUTTON] : [],
      row: r,
    });
    const at = (r: Row) => `line ${r.at.line}`;
    const items: (RowItem | vscode.QuickPickItem)[] = [
      ...[...atCursor].map((r) => item(r, `${at(r)}, at the cursor`)),
      ...fileLevel.map((r) => item(r)),
    ];
    if (placed.length) {
      items.push({ label: "in the file", kind: vscode.QuickPickItemKind.Separator });
      items.push(...placed.map((r) => item(r, at(r))));
    }
    const last = uri ? this.lastPicked.get(uri.toString()) : undefined;
    const qp = vscode.window.createQuickPick<RowItem | vscode.QuickPickItem>();
    qp.title = uri ? `heph: targets attached to ${vscode.workspace.asRelativePath(uri)}` : "heph: targets";
    qp.placeholder = "Pick one to run";
    qp.matchOnDescription = true;
    qp.items = items;
    const lastItem = items.find((i) => "row" in i && runKey(i.row) === last);
    if (lastItem && !atCursor.size) {
      qp.activeItems = [lastItem];
    }
    const chosen = await new Promise<RowItem | undefined>((resolve) => {
      qp.onDidAccept(() => {
        const sel = qp.selectedItems[0];
        resolve(sel && "row" in sel ? sel : undefined);
        qp.hide();
      });
      qp.onDidTriggerItemButton(({ item: on }) => {
        qp.hide();
        if (uri && "row" in on) {
          void this.inspectRows([on.row], uri, "run_picker_button");
        }
      });
      qp.onDidHide(() => {
        resolve(undefined);
        qp.dispose();
      });
      qp.show();
    });
    return chosen ? this.runRow(chosen.row, uri) : undefined;
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

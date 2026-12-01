import * as vscode from "vscode";
import {
  ActionEntry,
  FileActions,
  Runnable,
  commandText,
  entries,
  entriesAtLine,
  entryTitle,
  layoutLenses,
  runKey,
  runnableFromArgs,
  runnableOf,
} from "./actions";
import { HephActivity } from "./activity";
import { FileActionsStore } from "./fileactions";
import { ActionRunner } from "./runner";

// The buttons. Three ways to reach a file's actions, so none needs scrolling
// to the top of the file or the command palette:
//
// - Code lenses: the file-level ones on line 0, each symbol's on its line.
//   A line with more than three collapses into "⋯ N more".
// - The editor title's Run menu (top right, next to VS Code's own run
//   button, always in view): "heph: run…" and "heph: debug…" pick among the
//   file's actions, the symbol at the cursor first; "rerun last" repeats
//   the last click from anywhere.
// - The editor context menu: "heph: run action at cursor…" for the symbol
//   the cursor is in.
//
// The Test Explorer (testing.ts) adds VS Code's own gutter icons, "Run Test
// at Cursor" and "Run Tests in Current File" for test actions.

export const RUN_ACTION = "heph.runAction";
export const RUN_FILE = "heph.v1.actions.run";
export const DEBUG_FILE = "heph.v1.actions.debug";
export const AT_CURSOR = "heph.v1.actions.atCursor";
export const RERUN = "heph.v1.actions.rerun";
export const PICK = "heph.v1.actions.pick";

const LENS_SETTING = "heph.v1.actions.codelens";

// The `resourcePath`s whose last rows have run/test or debug buttons, for
// the editor title menu's `when` clauses (`resourcePath in …`), so the
// buttons show per editor, split editors included.
const RUN_PATHS = "heph.v1.actions.runPaths";
const DEBUG_PATHS = "heph.v1.actions.debugPaths";

const RUN_KINDS: ReadonlySet<string> = new Set(["test", "run"]);
const DEBUG_KINDS: ReadonlySet<string> = new Set(["debug"]);

function folderOf(uri: vscode.Uri | undefined): vscode.WorkspaceFolder | undefined {
  return uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
}

function entryRunnable(e: ActionEntry): Runnable {
  return runnableOf(e.row, e.symbol);
}

export class ActionLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly store: FileActionsStore,
    activity: HephActivity
  ) {
    this.disposables = [
      this.changed,
      store.onDidInvalidate(() => this.changed.fire()),
      activity.onDidChangePaused(() => this.changed.fire()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(LENS_SETTING)) {
          this.changed.fire();
        }
      }),
    ];
  }

  async provideCodeLenses(doc: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    if (!vscode.workspace.getConfiguration().get<boolean>(LENS_SETTING, true) || !this.store.eligible(doc.uri)) {
      return [];
    }
    const fa = await this.store.get(doc, { auto: true, token });
    if (!fa || token.isCancellationRequested) {
      return [];
    }
    const uri = doc.uri.toString();
    return layoutLenses(entries(fa)).map((item) => {
      const line = Math.min(item.line, doc.lineCount - 1);
      const range = new vscode.Range(line, 0, line, 0);
      if (item.kind === "one") {
        const e = item.entry;
        return new vscode.CodeLens(range, {
          title: entryTitle(e),
          tooltip: `${e.row.addr}\n${commandText(e.symbol ?? e.row)}`,
          command: RUN_ACTION,
          arguments: [e.row, e.symbol, uri],
        });
      }
      return new vscode.CodeLens(range, {
        title: `⋯ ${item.entries.length} more`,
        tooltip: item.entries.map((e) => `${e.symbol?.label ?? e.row.label} (${e.row.addr})`).join("\n"),
        command: PICK,
        arguments: [item.entries, uri],
      });
    });
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

interface EntryItem extends vscode.QuickPickItem {
  entry: ActionEntry;
}

export class ActionCommands implements vscode.Disposable {
  // The last button picked per file, offered first next time.
  private readonly lastPicked = new Map<string, string>();
  private readonly runPaths = new Set<string>();
  private readonly debugPaths = new Set<string>();
  private readonly disposables: vscode.Disposable[];
  private refreshTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: FileActionsStore,
    private readonly runner: ActionRunner,
    private readonly reportFailure: (message: string, err: unknown) => Promise<void>
  ) {
    this.disposables = [
      vscode.commands.registerCommand(RUN_ACTION, (row: unknown, symbol?: unknown, uri?: string) =>
        this.runAction(row, symbol, uri)
      ),
      vscode.commands.registerCommand(RUN_FILE, (uri?: vscode.Uri) => this.pickAndRun(uri, RUN_KINDS)),
      vscode.commands.registerCommand(DEBUG_FILE, (uri?: vscode.Uri) => this.pickAndRun(uri, DEBUG_KINDS)),
      vscode.commands.registerCommand(AT_CURSOR, () => this.atCursor()),
      vscode.commands.registerCommand(RERUN, () => this.runner.rerunLast()),
      vscode.commands.registerCommand(PICK, (list: ActionEntry[], uri?: string) =>
        this.pickFrom(list, uri ? vscode.Uri.parse(uri) : undefined)
      ),
      store.onDidResolve(({ uri, actions }) => this.track(uri, actions)),
      // Ask for what is on screen: the title buttons need rows even when
      // the lenses are off, and after an invalidation.
      vscode.window.onDidChangeVisibleTextEditors(() => this.refreshVisible()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (vscode.window.visibleTextEditors.some((ed) => ed.document === e.document)) {
          this.scheduleRefresh();
        }
      }),
      store.onDidInvalidate(() => this.scheduleRefresh()),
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

  private track(uri: vscode.Uri, actions: FileActions | undefined): void {
    if (uri.scheme !== "file") {
      return;
    }
    const p = uri.fsPath;
    const before = this.runPaths.has(p) + "," + this.debugPaths.has(p);
    const list = actions ? entries(actions) : [];
    const set = (paths: Set<string>, on: boolean) => (on ? paths.add(p) : paths.delete(p));
    set(this.runPaths, list.some((e) => RUN_KINDS.has(e.row.action)));
    set(this.debugPaths, list.some((e) => DEBUG_KINDS.has(e.row.action)));
    if (before !== this.runPaths.has(p) + "," + this.debugPaths.has(p)) {
      void vscode.commands.executeCommand("setContext", RUN_PATHS, [...this.runPaths]);
      void vscode.commands.executeCommand("setContext", DEBUG_PATHS, [...this.debugPaths]);
    }
  }

  // A lens click: the row, the symbol when the button is a symbol's, and
  // the document. The language server's own lenses send the row alone.
  private runAction(rowArg: unknown, symbolArg?: unknown, uri?: string): Promise<number | undefined> {
    const r = runnableFromArgs(rowArg, symbolArg);
    if (!r) {
      void vscode.window.showErrorMessage("heph: this button's action is not one this extension can run; is it up to date?");
      return Promise.resolve(undefined);
    }
    const docUri = uri ? vscode.Uri.parse(uri) : vscode.window.activeTextEditor?.document.uri;
    if (docUri) {
      this.lastPicked.set(docUri.toString(), runKey(r));
    }
    return this.runner.run(r, folderOf(docUri));
  }

  private async document(uri?: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    uri = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showErrorMessage("heph: open a file to run its actions.");
      return undefined;
    }
    const key = uri.toString();
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key) ?? vscode.workspace.openTextDocument(uri);
  }

  // Explicit: asked even while automatic requests are paused.
  private async actionsOf(doc: vscode.TextDocument): Promise<FileActions | undefined> {
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "heph: listing actions" },
        () => this.store.get(doc, { auto: false })
      );
    } catch (err) {
      await this.reportFailure("heph: failed to list the file's actions", err);
      return undefined;
    }
  }

  private cursorLine(doc: vscode.TextDocument): number | undefined {
    const ed = vscode.window.activeTextEditor;
    return ed?.document === doc ? ed.selection.active.line : undefined;
  }

  // The title buttons: one action runs at once; several open a picker with
  // the symbol at the cursor and the last one picked first.
  private async pickAndRun(uri: vscode.Uri | undefined, kinds: ReadonlySet<string>): Promise<number | undefined> {
    const doc = await this.document(uri);
    if (!doc) {
      return undefined;
    }
    const fa = await this.actionsOf(doc);
    if (!fa) {
      return undefined;
    }
    const list = entries(fa, kinds);
    if (!list.length) {
      const what = kinds === DEBUG_KINDS ? "debug" : "run or test";
      void vscode.window.showInformationMessage(
        `heph: nothing to ${what} in ${vscode.workspace.asRelativePath(doc.uri)}${skippedNote(fa)}.`
      );
      return undefined;
    }
    if (list.length === 1) {
      return this.runEntry(list[0], doc.uri);
    }
    return this.pickFrom(list, doc.uri, this.cursorLine(doc));
  }

  private async atCursor(): Promise<number | undefined> {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
      void vscode.window.showErrorMessage("heph: open a file to run the action at the cursor.");
      return undefined;
    }
    const fa = await this.actionsOf(ed.document);
    if (!fa) {
      return undefined;
    }
    const here = entriesAtLine(entries(fa), ed.selection.active.line);
    if (!here.length) {
      void vscode.window.showInformationMessage("heph: no action for the code at the cursor.");
      return undefined;
    }
    return here.length === 1 ? this.runEntry(here[0], ed.document.uri) : this.pickFrom(here, ed.document.uri);
  }

  private runEntry(e: ActionEntry, uri: vscode.Uri | undefined): Promise<number | undefined> {
    const r = entryRunnable(e);
    if (uri) {
      this.lastPicked.set(uri.toString(), runKey(r));
    }
    return this.runner.run(r, folderOf(uri));
  }

  private async pickFrom(list: ActionEntry[], uri: vscode.Uri | undefined, cursorLine?: number): Promise<number | undefined> {
    const atCursor = new Set(cursorLine === undefined ? [] : entriesAtLine(list, cursorLine));
    const fileLevel = list.filter((e) => !e.symbol);
    const symbols = list.filter((e) => e.symbol && !atCursor.has(e));
    const item = (e: ActionEntry, note?: string): EntryItem => ({
      label: e.symbol ? `${entryTitle(e)} ${e.symbol.name}` : entryTitle(e),
      description: note ? `${e.row.addr} · ${note}` : e.row.addr,
      detail: commandText(e.symbol ?? e.row),
      entry: e,
    });
    const items: (EntryItem | vscode.QuickPickItem)[] = [
      ...[...atCursor].map((e) => item(e, `line ${e.line + 1}, at the cursor`)),
      ...fileLevel.map((e) => item(e)),
    ];
    if (symbols.length) {
      items.push({ label: "symbols", kind: vscode.QuickPickItemKind.Separator });
      items.push(...symbols.map((e) => item(e, `line ${e.line + 1}`)));
    }
    const last = uri ? this.lastPicked.get(uri.toString()) : undefined;
    const qp = vscode.window.createQuickPick<EntryItem | vscode.QuickPickItem>();
    qp.title = uri ? `heph: actions of ${vscode.workspace.asRelativePath(uri)}` : "heph: actions";
    qp.placeholder = "Pick an action to run";
    qp.matchOnDescription = true;
    qp.items = items;
    const lastItem = items.find((i) => "entry" in i && runKey(entryRunnable(i.entry)) === last);
    if (lastItem && !atCursor.size) {
      qp.activeItems = [lastItem];
    }
    const chosen = await new Promise<EntryItem | undefined>((resolve) => {
      qp.onDidAccept(() => {
        const sel = qp.selectedItems[0];
        resolve(sel && "entry" in sel ? sel : undefined);
        qp.hide();
      });
      qp.onDidHide(() => {
        resolve(undefined);
        qp.dispose();
      });
      qp.show();
    });
    return chosen ? this.runEntry(chosen.entry, uri) : undefined;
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

// Why a file has no button, for the "nothing to run" message.
function skippedNote(fa: FileActions): string {
  const reasons = [...new Set(fa.skipped.map((s) => s.reason))];
  return reasons.length ? ` (skipped: ${reasons.join(", ")})` : "";
}

import * as vscode from "vscode";
import { spawn } from "child_process";
import path = require("path");
import { ErrorCodes, ResponseError } from "vscode-languageclient/node";
import { bin } from "./bin";
import { HephLanguageClient } from "./lsp";

// This workspace's heph sessions: the `heph/sessions` request, whose rows are
// `heph session list --json`'s (that command answers when the server does
// not serve the request). Polled, since there is no change notification:
// every second while a session is live, every 5 s otherwise, and only while
// the window is focused and the view is visible.
//
// Live sessions also arrive as `$/progress` from the server, which VS Code
// shows in the status bar on its own.
//
// Never reads `~/.heph/sessions/` (heph-internal layout), and never cancels or
// signals a session: attach and show open a terminal running
// `heph session attach|show <id>`, whose own `q` detaches. A click opens a
// live session with `attach` and an ended one with `show`; `attach` on an
// ended one replays its recording (log lines, failure report) and stops on
// the final frame.

export const VIEW_ID = "heph.v1.sessions";
export const ATTACH = "heph.v1.sessions.attach";
export const SHOW = "heph.v1.sessions.show";
export const REFRESH = "heph.v1.sessions.refresh";
export const SESSION_TASK_TYPE = "heph-session";

const SESSIONS = "heph/sessions";
const WINDOW_FOCUS = "heph/windowFocus";
const LIVE_MS = 1000;
const IDLE_MS = 5000;

export interface SessionProgress {
  done: number;
  total: number | null;
  total_complete: boolean;
  running_ops: number;
  failed: number;
}

export interface SessionRow {
  id: string;
  argv: string[];
  cwd?: string | null;
  // running, waiting, quiet, ok, failed, lost, unknown (additive).
  state: string;
  started_unix_ms?: number;
  exit_code?: number | null;
  panicked?: boolean;
  progress?: SessionProgress | null;
  now?: string | null;
}

const LIVE_STATES = new Set(["running", "waiting", "quiet"]);

export function isLive(s: SessionRow): boolean {
  return LIVE_STATES.has(s.state);
}

export function parseSessions(v: unknown): SessionRow[] | undefined {
  if (!Array.isArray(v)) {
    return undefined;
  }
  return v.filter(
    (s): s is SessionRow =>
      typeof s === "object" &&
      s !== null &&
      typeof (s as SessionRow).id === "string" &&
      typeof (s as SessionRow).state === "string" &&
      Array.isArray((s as SessionRow).argv)
  );
}

export function sessionLabel(s: SessionRow): string {
  const [first, ...rest] = s.argv;
  return [first ? path.basename(first) : "heph", ...rest].join(" ");
}

export function sessionDescription(s: SessionRow): string {
  const parts = [s.state];
  const p = s.progress;
  if (p) {
    parts.push(p.total !== null ? `${p.done}/${p.total}${p.total_complete ? "" : "~"}` : `${p.done}`);
    if (p.failed) {
      parts.push(`${p.failed} failed`);
    }
  }
  if (!isLive(s) && typeof s.exit_code === "number") {
    parts.push(`exit ${s.exit_code}`);
  }
  return parts.join(" · ");
}

function stateIcon(s: SessionRow): vscode.ThemeIcon {
  switch (s.state) {
    case "running":
      return new vscode.ThemeIcon("sync~spin");
    case "waiting":
      return new vscode.ThemeIcon("watch");
    case "quiet":
      return new vscode.ThemeIcon("circle-outline");
    case "ok":
      return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
    case "failed":
      return new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
    default:
      return new vscode.ThemeIcon("question");
  }
}

// `heph/windowFocus {focused}`: the server polls sessions only while the
// window is focused. Sent on every (re)start and on every change.
export function trackWindowFocus(lsp: HephLanguageClient): vscode.Disposable {
  const send = (focused: boolean) => {
    void lsp.runningClient()?.sendNotification(WINDOW_FOCUS, { focused }).catch(() => undefined);
  };
  return vscode.Disposable.from(
    lsp.onDidStart(() => send(vscode.window.state.focused)),
    vscode.window.onDidChangeWindowState((s) => send(s.focused))
  );
}

export class SessionsView implements vscode.TreeDataProvider<SessionRow>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: vscode.TreeView<SessionRow>;
  private rows: SessionRow[] = [];
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private serverLacksMethod = false;
  private lastError: string | undefined;
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly lsp: HephLanguageClient,
    private readonly output: vscode.OutputChannel
  ) {
    this.view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    this.disposables = [
      this.view,
      this.changed,
      this.view.onDidChangeVisibility(() => this.schedule(0)),
      vscode.window.onDidChangeWindowState(() => this.schedule(0)),
      lsp.onDidStart(() => {
        this.serverLacksMethod = false;
        this.schedule(0);
      }),
      vscode.commands.registerCommand(ATTACH, (s?: SessionRow) => this.openTerminal("attach", s)),
      vscode.commands.registerCommand(SHOW, (s?: SessionRow) => this.openTerminal("show", s)),
      vscode.commands.registerCommand(REFRESH, () => this.schedule(0)),
    ];
    this.schedule(0);
  }

  private active(): boolean {
    return this.view.visible && vscode.window.state.focused;
  }

  private schedule(ms: number): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.active()) {
      return;
    }
    this.timer = setTimeout(() => void this.poll(), ms);
  }

  private async poll(): Promise<void> {
    this.timer = undefined;
    if (this.polling || !this.active()) {
      return;
    }
    this.polling = true;
    try {
      this.rows = await this.fetch();
      this.lastError = undefined;
      this.view.message = undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== this.lastError) {
        this.output.appendLine(`heph: listing sessions failed: ${message}`);
        this.lastError = message;
      }
      this.view.message = "Could not list heph sessions; see the heph Language Server output.";
    } finally {
      this.polling = false;
    }
    this.changed.fire();
    this.schedule(this.rows.some(isLive) ? LIVE_MS : IDLE_MS);
  }

  private async fetch(): Promise<SessionRow[]> {
    const client = this.serverLacksMethod ? undefined : this.lsp.runningClient();
    if (client) {
      try {
        const rows = parseSessions(await client.sendRequest<unknown>(SESSIONS, {}));
        if (!rows) {
          throw new Error(`${SESSIONS}: unexpected response`);
        }
        return rows;
      } catch (err) {
        if (!(err instanceof ResponseError && err.code === ErrorCodes.MethodNotFound)) {
          throw err;
        }
        this.serverLacksMethod = true;
      }
    }
    return sessionList();
  }

  getTreeItem(s: SessionRow): vscode.TreeItem {
    const item = new vscode.TreeItem(sessionLabel(s), vscode.TreeItemCollapsibleState.None);
    item.id = s.id;
    item.description = sessionDescription(s);
    item.iconPath = stateIcon(s);
    item.contextValue = isLive(s) ? "heph.session.live" : "heph.session.ended";
    const tip = new vscode.MarkdownString();
    tip.appendMarkdown(`**${s.id}** · ${s.state}\n\n`);
    tip.appendCodeblock(s.argv.join(" "), "sh");
    if (s.now) {
      tip.appendText(`Now: ${s.now}\n\n`);
    }
    if (s.started_unix_ms) {
      tip.appendText(`Started ${new Date(s.started_unix_ms).toLocaleString()}\n\n`);
    }
    if (s.cwd) {
      tip.appendText(`In ${s.cwd}\n`);
    }
    item.tooltip = tip;
    item.command = { command: isLive(s) ? ATTACH : SHOW, title: "Open", arguments: [s] };
    return item;
  }

  getChildren(s?: SessionRow): SessionRow[] {
    return s ? [] : this.rows;
  }

  // As a task, not a bare terminal: a terminal whose process exits closes
  // (or is wiped) at once, and both commands exit by themselves: `show`
  // after printing, `attach` when the session ends, at once for one that
  // already has. A task terminal keeps what was printed, the final frame
  // included, until a key closes it.
  private async openTerminal(verb: "attach" | "show", s?: SessionRow): Promise<void> {
    if (!s?.id) {
      return;
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    const task = new vscode.Task(
      // A fresh identity per click: a second click opens another terminal
      // rather than VS Code's "task is already active" prompt.
      { type: SESSION_TASK_TYPE, id: s.id, verb, nonce: String(Date.now()) },
      folder ?? vscode.TaskScope.Workspace,
      `session ${verb} ${s.id}`,
      "heph",
      new vscode.ProcessExecution(bin(), ["session", verb, s.id], { cwd: folder?.uri.fsPath })
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.New,
      // Keystrokes (`q`, tab) go to the TUI.
      focus: true,
      echo: false,
      clear: false,
      showReuseMessage: true,
    };
    try {
      await vscode.tasks.executeTask(task);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `heph: could not open session ${s.id}: ${err instanceof Error ? err.message : err}`
      );
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

// `heph session list --json`, from the workspace root: this workspace's
// sessions, live first.
function sessionList(): Promise<SessionRow[]> {
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return new Promise((resolve, reject) => {
    const proc = spawn(bin(), ["session", "list", "--json"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => proc.kill(), 10_000);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`\`heph session list\` exited ${code}: ${stderr.trim() || "no output"}`));
        return;
      }
      let rows: SessionRow[] | undefined;
      try {
        rows = parseSessions(JSON.parse(stdout));
      } catch {
        rows = undefined;
      }
      if (!rows) {
        reject(new Error("`heph session list --json`: unexpected output"));
        return;
      }
      resolve(rows);
    });
  });
}

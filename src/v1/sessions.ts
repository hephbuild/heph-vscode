import * as vscode from "vscode";
import { spawn } from "child_process";
import path = require("path");
import { z } from "zod";
import { ErrorCodes, ResponseError } from "vscode-languageclient/node";
import { bin } from "./bin";
import { listOf } from "./schema";
import { trackFeature, trackFeatureOnce } from "../telemetry";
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
// signals a session: a click (or the inline action) opens a shell terminal
// running `heph session attach <id>`, whose own `q` detaches. The dashboard
// follows a live session, and on an ended one it replays the recording and
// holds the final state, explorable, until `q`.

export const VIEW_ID = "heph.v1.sessions";
export const ATTACH = "heph.v1.sessions.attach";
export const REFRESH = "heph.v1.sessions.refresh";

const SESSIONS = "heph/sessions";
const WINDOW_FOCUS = "heph/windowFocus";
const LIVE_MS = 1000;
const IDLE_MS = 5000;

// A row of `heph session list --json`. Only what the view cannot do without is
// required; anything else that does not fit counts as unset.
const SessionRowSchema = z.object({
  id: z.string(),
  argv: z.array(z.string()),
  // running, waiting, quiet, ok, failed, lost, unknown (additive).
  state: z.string(),
  cwd: z.string().nullish().catch(undefined),
  started_unix_ms: z.number().nullish().catch(undefined),
  exit_code: z.number().nullish().catch(undefined),
  panicked: z.boolean().nullish().catch(undefined),
  progress: z
    .object({
      done: z.number(),
      total: z.number().nullable(),
      total_complete: z.boolean(),
      running_ops: z.number(),
      failed: z.number(),
    })
    .nullish()
    .catch(undefined),
  now: z.string().nullish().catch(undefined),
});

export type SessionRow = z.infer<typeof SessionRowSchema>;

const LIVE_STATES = new Set(["running", "waiting", "quiet"]);

export function isLive(s: SessionRow): boolean {
  return LIVE_STATES.has(s.state);
}

export function parseSessions(v: unknown): SessionRow[] | undefined {
  return listOf(SessionRowSchema).safeParse(v).data;
}

// The view's order: live sessions first, then ended ones, newest first in
// each. heph sends rows sorted by id, oldest first; an id leads with its start
// time in fixed-width base32, so ids compare by start.
export function orderSessions(rows: SessionRow[]): SessionRow[] {
  const newest = (a: SessionRow, b: SessionRow) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  return [...rows].sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || newest(a, b));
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
      this.view.onDidChangeVisibility((e) => {
        if (e.visible) {
          trackFeatureOnce("sessions_view");
        }
        this.schedule(0);
      }),
      vscode.window.onDidChangeWindowState(() => this.schedule(0)),
      lsp.onDidStart(() => {
        this.serverLacksMethod = false;
        this.schedule(0);
      }),
      vscode.commands.registerCommand(ATTACH, (s?: SessionRow) => this.attach(s)),
      vscode.commands.registerCommand(REFRESH, () => {
        trackFeature("refresh_sessions", "command");
        this.schedule(0);
      }),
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
      this.rows = orderSessions(await this.fetch());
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
    item.command = { command: ATTACH, title: "Attach", arguments: [s] };
    return item;
  }

  getChildren(s?: SessionRow): SessionRow[] {
    return s ? [] : this.rows;
  }

  // In the user's shell, in a terminal of its own: the integrated terminal is
  // a PTY, so `attach` draws the interactive TUI (without a terminal it
  // follows in line form and exits at the end) and keystrokes (`q`, tab, the
  // dashboard's navigation) reach it. An interactive `attach` holds the final
  // state after the session ends until `q`, and the shell stays when it exits.
  private attach(s?: SessionRow): void {
    if (!s?.id) {
      return;
    }
    trackFeature("attach_session", "sessions_view", { live: isLive(s) });
    const folder = vscode.workspace.workspaceFolders?.[0];
    const terminal = vscode.window.createTerminal({
      name: `heph session ${s.id}`,
      cwd: folder?.uri,
      iconPath: new vscode.ThemeIcon("terminal"),
    });
    terminal.show(false);
    terminal.sendText(shellCommand([bin(), "session", "attach", s.id]));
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

// A command line for a POSIX shell (or PowerShell, for words that need no
// quoting): words with anything but safe characters are single-quoted.
export function shellCommand(argv: string[]): string {
  return argv.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ");
}

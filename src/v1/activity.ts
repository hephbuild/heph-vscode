import * as vscode from "vscode";

// What the extension is asking heph for, shown in the status bar, and the
// switch that pauses the requests nobody asked for explicitly.
//
// Automatic requests are the ones the editor sends on its own as documents
// open and change: document symbols, for the copy-address lenses and for
// VS Code's outline, breadcrumbs and sticky scroll. Each one makes heph list
// the document's targets. Paused, none is sent and the in-flight ones are
// cancelled; explicit requests (`heph: copy target address`, a lens click)
// still go through.

export const TOGGLE_COMMAND = "heph.v1.autoFetch.toggle";
// The command's argument when the status bar item runs it.
export const STATUS_BAR = "statusBar";

const PAUSED_KEY = "heph.v1.autoFetchPaused";
// Context key: the editor title's run/debug buttons show on every file while
// paused, since no rows say which files have actions.
export const PAUSED_CONTEXT = "heph.v1.autoFetch.paused";

interface InFlight {
  label: string;
  auto: boolean;
  cts: vscode.CancellationTokenSource;
}

export class HephActivity implements vscode.Disposable {
  private readonly inflight = new Set<InFlight>();
  private readonly item: vscode.StatusBarItem;
  private readonly pausedChanged = new vscode.EventEmitter<boolean>();
  readonly onDidChangePaused = this.pausedChanged.event;
  private paused_: boolean;

  // Paused survives a reload: the workspace it was paused for is as heavy
  // the next time.
  constructor(private readonly state: vscode.Memento) {
    this.paused_ = state.get<boolean>(PAUSED_KEY, false);
    // Where and how v0 shows heph's activity: right side, priority 999,
    // `$(heph-logo) heph`, spinning while requests are in flight.
    this.item = vscode.window.createStatusBarItem(
      "heph.activity",
      vscode.StatusBarAlignment.Right,
      999
    );
    this.item.name = "heph";
    this.item.command = { command: TOGGLE_COMMAND, title: "heph", arguments: [STATUS_BAR] };
    this.render();
    this.item.show();
    void vscode.commands.executeCommand("setContext", PAUSED_CONTEXT, this.paused_);
  }

  get paused(): boolean {
    return this.paused_;
  }

  async setPaused(paused: boolean): Promise<void> {
    if (paused === this.paused_) {
      return;
    }
    this.paused_ = paused;
    await this.state.update(PAUSED_KEY, paused);
    void vscode.commands.executeCommand("setContext", PAUSED_CONTEXT, paused);
    if (paused) {
      for (const f of this.inflight) {
        if (f.auto) {
          f.cts.cancel();
        }
      }
    }
    this.render();
    this.pausedChanged.fire(paused);
  }

  // Runs `run` as one request in the status bar. Its token is cancelled when
  // `token` is, and for an automatic request when automatic ones are paused.
  async track<T>(
    label: string,
    opts: { auto: boolean; token?: vscode.CancellationToken },
    run: (token: vscode.CancellationToken) => Promise<T>
  ): Promise<T> {
    const f: InFlight = { label, auto: opts.auto, cts: new vscode.CancellationTokenSource() };
    const sub = opts.token?.onCancellationRequested(() => f.cts.cancel());
    if (opts.token?.isCancellationRequested) {
      f.cts.cancel();
    }
    this.inflight.add(f);
    this.render();
    try {
      return await run(f.cts.token);
    } finally {
      this.inflight.delete(f);
      sub?.dispose();
      f.cts.dispose();
      this.render();
    }
  }

  private render(): void {
    const n = this.inflight.size;
    const tip = new vscode.MarkdownString();
    if (this.paused_) {
      this.item.text = n ? "$(sync~spin) heph $(debug-pause)" : "$(debug-pause) heph";
      this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      tip.appendMarkdown(
        "**heph: automatic target listing is paused.** Code lenses, the outline and breadcrumbs " +
          "don't ask heph for targets; `heph: copy target address` still does, on demand.\n\n"
      );
    } else {
      this.item.text = n ? "$(sync~spin) heph" : "$(heph-logo) heph";
      this.item.backgroundColor = undefined;
    }
    if (n) {
      tip.appendMarkdown(`${n} request${n === 1 ? "" : "s"} to heph in flight:\n\n`);
      for (const f of this.inflight) {
        tip.appendMarkdown(`- ${f.auto ? "" : "(explicit) "}`);
        tip.appendText(f.label);
        tip.appendMarkdown("\n");
      }
      tip.appendMarkdown("\n");
    } else if (!this.paused_) {
      tip.appendMarkdown("heph is idle.\n\n");
    }
    tip.appendMarkdown(
      this.paused_ ? "Click to resume automatic target listing." : "Click to pause automatic target listing."
    );
    this.item.tooltip = tip;
  }

  dispose(): void {
    for (const f of this.inflight) {
      f.cts.cancel();
    }
    this.item.dispose();
    this.pausedChanged.dispose();
  }
}

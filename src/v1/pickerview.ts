import * as vscode from "vscode";
import { z } from "zod";
import { AddrItem, isInternal, searchAddresses } from "./addrsearch";

// The target picker's list: a search box and the targets that match, in an
// editor tab. VS Code's own QuickPick has rows of a fixed height, which cut
// long titles and addresses; an extension's own UI cannot float like it. The
// page (`media/picker.js`) draws and handles keys; what is listed, and in what
// order, is decided here, by `searchAddresses`.

// More rows than anyone reads: the page asks to narrow the search instead.
export const MAX_ROWS = 500;

export interface PickerState {
  title: string;
  // In the search box while it is empty.
  placeholder: string;
  busy: boolean;
  items: readonly AddrItem[];
}

export interface PickerRow {
  addr: string;
  title?: string;
  // Drawn faded.
  internal: boolean;
  // Where it comes from, in short and in full, on the first of the
  // neighbours that share it.
  source?: { label: string; full: string };
}

// From the page. `query` is what its search box held at the time.
const Message = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("query"), query: z.string() }),
  // `addr` is the row the page had selected, if it had any.
  z.object({ type: z.literal("pick"), query: z.string(), addr: z.string().optional(), inspect: z.boolean() }),
  z.object({ type: z.literal("close") }),
]);

// The function called, or the label as it is when it is not a call's.
export function sourceLabel(call: string): string {
  return /^[\w.]+(?=\()/.exec(call)?.[0] ?? call;
}

export function pickerRows(items: readonly AddrItem[]): PickerRow[] {
  return items.map(({ addr, title, call }, i) => ({
    addr,
    title,
    internal: isInternal(addr),
    source: call && call !== items[i - 1]?.call ? { label: sourceLabel(call), full: call } : undefined,
  }));
}

function html(webview: vscode.Webview, media: vscode.Uri): string {
  const file = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
<link rel="stylesheet" href="${file("picker.css")}">
</head>
<body>
<header>
<h1 id="title"></h1>
<input id="query" type="text" role="combobox" aria-expanded="true" aria-controls="list" aria-labelledby="title" autocomplete="off" spellcheck="false" autofocus>
<div id="busy" hidden></div>
</header>
<div id="list" role="listbox" aria-labelledby="title"></div>
<p id="note" role="status"></p>
<template id="row">
<div class="row" role="option">
<div class="text"><div class="title"></div><div class="addr"></div></div>
<span class="source"></span>
<button tabindex="-1" aria-label="Inspect target"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor"><circle cx="8" cy="8" r="6.5"/><path d="M8 7v4.5M8 4.5v1"/></svg></button>
</div>
</template>
<script src="${file("picker.js")}"></script>
</body>
</html>`;
}

export function createPickerPanel(extensionUri: vscode.Uri, title: string): vscode.WebviewPanel {
  const media = vscode.Uri.joinPath(extensionUri, "media");
  const panel = vscode.window.createWebviewPanel("heph.targetPicker", title, vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: [media],
  });
  panel.webview.html = html(panel.webview, media);
  return panel;
}

// Runs the picker in `panel` until it closes: a target is chosen, Escape, or
// another tab is shown over it.
export class PickerView implements vscode.Disposable {
  private readonly picked = new vscode.EventEmitter<{ addr: string; inspect: boolean }>();
  readonly onDidPick = this.picked.event;
  private readonly closed = new vscode.EventEmitter<void>();
  readonly onDidClose = this.closed.event;
  private query = "";
  private ready = false;
  private open = true;

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private state: PickerState
  ) {
    panel.webview.onDidReceiveMessage((m) => this.receive(m));
    panel.onDidChangeViewState(() => {
      if (!panel.visible) {
        this.dispose();
      }
    });
    panel.onDidDispose(() => {
      this.open = false;
      this.closed.fire();
      this.closed.dispose();
      this.picked.dispose();
    });
  }

  update(change: Partial<PickerState>): void {
    this.state = { ...this.state, ...change };
    if (this.open) {
      this.panel.title = this.state.title;
      this.render();
    }
  }

  dispose(): void {
    if (this.open) {
      this.panel.dispose();
    }
  }

  private receive(raw: unknown): void {
    const message = Message.safeParse(raw).data;
    switch (message?.type) {
      case "ready":
        this.ready = true;
        this.render();
        break;
      case "query":
        this.query = message.query;
        this.render();
        break;
      case "pick": {
        // Enter can overtake the list for the last keystrokes: a selection
        // the query excludes is from the previous one.
        const shown = searchAddresses(this.state.items, message.query);
        const chosen = shown.find((i) => i.addr === message.addr) ?? shown[0];
        if (chosen) {
          this.picked.fire({ addr: chosen.addr, inspect: message.inspect });
        }
        break;
      }
      case "close":
        this.dispose();
        break;
    }
  }

  private render(): void {
    // Messages to a page that does not listen yet are lost.
    if (!this.ready) {
      return;
    }
    const { title, placeholder, busy, items } = this.state;
    const shown = searchAddresses(items, this.query);
    void this.panel.webview.postMessage({
      title,
      placeholder,
      busy,
      query: this.query,
      rows: pickerRows(shown.slice(0, MAX_ROWS)),
      hidden: Math.max(0, shown.length - MAX_ROWS),
    });
  }
}

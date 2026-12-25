import * as vscode from "vscode";
import { PickerMessage, PickerPage, PickerRow } from "../webview/messages";
import { AddrItem, isInternal, searchAddresses } from "./addrsearch";
import { PageChannel, createPagePanel } from "./webpage";

// The target picker's list: a search box and the targets that match, in an
// editor tab. VS Code's own QuickPick has rows of a fixed height, which cut
// long titles and addresses; an extension's own UI cannot float like it. The
// page (`src/webview/pages/picker.tsx`) draws and handles keys; what is
// listed, and in what order, is decided here, by `searchAddresses`.

// More rows than anyone reads: the page asks to narrow the search instead.
export const MAX_ROWS = 500;

export interface PickerState extends Pick<PickerPage, "title" | "placeholder" | "busy"> {
  items: readonly AddrItem[];
}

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

export function createPickerPanel(extensionUri: vscode.Uri, title: string): vscode.WebviewPanel {
  return createPagePanel(extensionUri, "picker", title);
}

// Runs the picker in `panel` until it closes: a target is chosen, Escape, or
// another tab is shown over it.
export class PickerView implements vscode.Disposable {
  private readonly picked = new vscode.EventEmitter<{ addr: string; inspect: boolean }>();
  readonly onDidPick = this.picked.event;
  private readonly closed = new vscode.EventEmitter<void>();
  readonly onDidClose = this.closed.event;
  private readonly page: PageChannel<PickerPage, PickerMessage>;
  private query = "";
  private open = true;

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private state: PickerState
  ) {
    this.page = new PageChannel(panel.webview, PickerMessage, (m) => this.receive(m));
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
    this.render();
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

  private receive(message: PickerMessage): void {
    switch (message.type) {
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
    const { title, placeholder, busy, items } = this.state;
    const shown = searchAddresses(items, this.query);
    this.page.show({
      title,
      placeholder,
      busy,
      query: this.query,
      rows: pickerRows(shown.slice(0, MAX_ROWS)),
      hidden: Math.max(0, shown.length - MAX_ROWS),
    });
  }
}

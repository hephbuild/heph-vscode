import * as vscode from "vscode";
import { z } from "zod";

// The host of the extension's own pages, `src/webview/pages/<name>.tsx`.
// A page is drawn from one state object, sent whole on every change, and
// answers with messages; both are declared in `src/webview/messages.ts`.

const Ready = z.object({ type: z.literal("ready") });

// Opens page `name` in an editor tab.
export function createPagePanel(extensionUri: vscode.Uri, name: string, title: string): vscode.WebviewPanel {
  const root = vscode.Uri.joinPath(extensionUri, "dist", "webview");
  const panel = vscode.window.createWebviewPanel(`heph.${name}`, title, vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: [root],
  });
  let open = true;
  panel.onDidDispose(() => (open = false));
  void vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, "index.html")).then(
    (bytes) => {
      if (open) {
        const values: Record<string, string> = {
          csp: panel.webview.cspSource,
          base: `${panel.webview.asWebviewUri(root)}/`,
          page: name,
        };
        panel.webview.html = new TextDecoder().decode(bytes).replace(/\{\{(\w+)\}\}/g, (whole, key) => values[key] ?? whole);
      }
    },
    (err) => vscode.window.showErrorMessage(`heph: cannot open the ${name} page: ${err instanceof Error ? err.message : err}`)
  );
  return panel;
}

// The two ends of a page's messages. What does not fit `schema` is dropped.
export class PageChannel<State, Message> {
  private ready = false;
  private last: { state: State } | undefined;

  constructor(
    private readonly webview: vscode.Webview,
    schema: z.ZodType<Message>,
    receive: (message: Message) => void
  ) {
    webview.onDidReceiveMessage((raw) => {
      if (Ready.safeParse(raw).success) {
        this.ready = true;
        this.post();
        return;
      }
      const message = schema.safeParse(raw);
      if (message.success) {
        receive(message.data);
      }
    });
  }

  show(state: State): void {
    this.last = { state };
    this.post();
  }

  // Messages to a page that does not listen yet are lost.
  private post(): void {
    if (this.ready && this.last) {
      void this.webview.postMessage(this.last.state);
    }
  }
}

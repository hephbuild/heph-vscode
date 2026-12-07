import * as vscode from "vscode";
import { activate as activateV1 } from "./v1/extension";
import { WebHost } from "./v1/web/host";

// The extension in VS Code for the Web (package.json `browser`): v1 only,
// with heph in a VM in the extension host (src/v1/web). v0 needs processes
// on a real machine (queries, tasks, debugging), which the web has not.
export function activate(context: vscode.ExtensionContext) {
  void vscode.commands.executeCommand("setContext", "heph.mode", "v1");

  if (vscode.workspace.getConfiguration("heph").get<string>("mode") === "v0") {
    void vscode.window.showWarningMessage(
      "heph: v0 mode is not available in VS Code for the Web; using v1."
    );
  }

  activateV1(context, (output) => new WebHost(context.extensionUri, output));
}

export function deactivate() {}

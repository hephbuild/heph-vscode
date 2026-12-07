import * as vscode from "vscode";
import { HephLanguageClient } from "./lsp";
import { ConfigSchemaProvider } from "./configschema";
import {
  AddrItem,
  COMMAND as COPY_TARGET_ADDRESS,
  COPY_COMMAND,
  CopyAddressCodeLens,
  CopyTargetAddress,
  PICK_COMMAND,
  copyAddress,
} from "./copyaddr";
import { HephActivity, TOGGLE_COMMAND } from "./activity";
import { HephHost } from "./host";

// `makeHost` says where heph runs: on this machine (desktop) or in a VM in
// the extension host (web). It gets the output channel to log to.
export function activate(
  context: vscode.ExtensionContext,
  makeHost: (output: vscode.OutputChannel) => HephHost & vscode.Disposable
) {
  console.log("heph-vscode (v1) is now active!");

  const output = vscode.window.createOutputChannel("heph Language Server");
  context.subscriptions.push(output);
  // Development and test runs also log to the console, where a test run
  // (the web suite's browser included) shows it.
  if (context.extensionMode !== vscode.ExtensionMode.Production) {
    const appendLine = output.appendLine.bind(output);
    output.appendLine = (line: string) => {
      console.log(`[heph] ${line}`);
      appendLine(line);
    };
  }

  const host = makeHost(output);
  context.subscriptions.push(host);

  const activity = new HephActivity(context.workspaceState);
  context.subscriptions.push(
    activity,
    vscode.commands.registerCommand(TOGGLE_COMMAND, () => activity.setPaused(!activity.paused))
  );

  const lsp = new HephLanguageClient(output, activity, host);
  context.subscriptions.push(
    new vscode.Disposable(() => {
      void lsp.stop();
    })
  );

  // Offers a "Show Log" action that reveals the server output channel where the
  // underlying failure (heph's stderr / crash reason) is logged.
  const reportFailure = async (message: string, err: unknown) => {
    output.appendLine(`${message}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    const showLog = "Show Log";
    const choice = await vscode.window.showErrorMessage(
      err instanceof Error ? err.message : `${message}: ${err}`,
      showLog
    );
    if (choice === showLog) {
      output.show(true);
    }
  };

  void lsp.start().catch((err) => {
    void reportFailure("heph: failed to start language server", err);
  });

  const configSchema = new ConfigSchemaProvider(output, host);
  context.subscriptions.push(configSchema);
  void configSchema.register(context).catch((err) => {
    output.appendLine(`heph: failed to register the .hephconfig schema: ${err}`);
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("heph.v1.lsp.restart", async () => {
      try {
        await lsp.restart();
        vscode.window.showInformationMessage("heph: language server restarted");
      } catch (err) {
        await reportFailure("heph: failed to restart language server", err);
      }
    })
  );

  const copyTargetAddress = new CopyTargetAddress(lsp, activity, reportFailure);
  context.subscriptions.push(
    vscode.commands.registerCommand(COPY_TARGET_ADDRESS, (uri?: vscode.Uri) =>
      copyTargetAddress.run(uri)
    ),
    vscode.commands.registerCommand(COPY_COMMAND, (addr: string) => copyAddress(addr)),
    vscode.commands.registerCommand(PICK_COMMAND, (items: AddrItem[]) =>
      copyTargetAddress.pickFrom(items)
    )
  );

  const lens = new CopyAddressCodeLens(lsp, activity);
  context.subscriptions.push(
    lens,
    vscode.languages.registerCodeLensProvider({ language: "hephbuild" }, lens)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("heph.v1.hello", async () => {
      await vscode.window.showInformationMessage("Hello from heph v1!");
    })
  );
}

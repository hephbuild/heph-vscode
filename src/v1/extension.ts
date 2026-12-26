import * as vscode from "vscode";
import { HephLanguageClient } from "./lsp";
import { ConfigSchemaProvider } from "./configschema";
import { AddrItem } from "./addrsearch";
import {
  COMMAND as COPY_TARGET_ADDRESS,
  COPY_COMMAND,
  CopyAddressCodeLens,
  INSPECT_COMMAND,
  LENS,
  PICK_COMMAND,
  TargetPicker,
  copyAddress,
} from "./copyaddr";
import { HephActivity, STATUS_BAR, TOGGLE_COMMAND } from "./activity";
import { InspectView, TARGETS_COMMAND, parseTargets } from "./inspect";
import { FileTargetsStore } from "./filetargets";
import { RowRunner } from "./runner";
import { InspectRows, RunCommands } from "./runui";
import { rowTargets } from "./rows";
import { HephTests } from "./testing";
import { SessionsView, trackWindowFocus } from "./sessions";
import { ConfigFiles, VersionTracker, askVersion } from "./version";
import { menuOrCommand, trackFeature } from "../telemetry";

export function activate(context: vscode.ExtensionContext) {
  console.log("heph-vscode (v1) is now active!");

  const output = vscode.window.createOutputChannel("heph Language Server");
  context.subscriptions.push(output);

  const activity = new HephActivity(context.workspaceState);
  context.subscriptions.push(
    activity,
    vscode.commands.registerCommand(TOGGLE_COMMAND, (from?: unknown) => {
      trackFeature(activity.paused ? "resume_listing" : "pause_listing", from === STATUS_BAR ? "status_bar" : "command");
      return activity.setPaused(!activity.paused);
    })
  );

  const lsp = new HephLanguageClient(output, activity);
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

  // Started first, so that what is asked for below waits for it; its
  // `onDidStart` cannot fire before they listen.
  void lsp.start().catch((err) => {
    void reportFailure("heph: failed to start language server", err);
  });

  const inspect = new InspectView(activity);
  context.subscriptions.push(inspect);

  const picker = new TargetPicker(
    context.extensionUri,
    lsp,
    activity,
    output,
    (addr, cwd, from) => inspect.inspect(addr, cwd, from),
    reportFailure
  );
  const inspectRows: InspectRows = (rows, uri, from) => picker.inspectFrom(rowTargets(rows), uri, from);

  const store = new FileTargetsStore(lsp, activity, output);
  const runner = new RowRunner(context.workspaceState, output);
  context.subscriptions.push(
    store,
    runner,
    new RunCommands(store, runner, inspectRows, reportFailure),
    new HephTests(store, runner, inspectRows),
    // The server's lenses are asked for again when what hides them changes.
    activity.onDidChangePaused(() => lsp.refreshLenses()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("heph.v1.actions.codelens")) {
        lsp.refreshLenses();
      }
    }),
    new SessionsView(lsp, output),
    trackWindowFocus(lsp)
  );

  const configFiles = new ConfigFiles();
  const configSchema = new ConfigSchemaProvider(output, configFiles);
  context.subscriptions.push(configFiles, configSchema);
  void configSchema.register(context).catch((err) => {
    output.appendLine(`heph: failed to register the .hephconfig schema: ${err}`);
  });

  // Another heph (a moved pin, another `heph.bin1`): nothing the old one
  // answered is kept. The rest of the views ask again when the server starts.
  // Runs in progress go on, with the heph they started with.
  const version = new VersionTracker(
    askVersion,
    (now, before) => {
      output.appendLine(`heph: ${before?.version ?? "no version"} → ${now.version} (${now.bin}): restarting`);
      store.clear();
      inspect.refreshAll();
      configSchema.refreshAll();
      lsp.restart().then(
        () => vscode.window.setStatusBarMessage(`heph: now ${now.version}, language server restarted`, 5000),
        (err) => reportFailure("heph: failed to restart language server", err)
      );
    },
    (err) => output.appendLine(`heph: ${err instanceof Error ? err.message : err}`)
  );
  void version.check();
  context.subscriptions.push(
    configFiles.onDidChange(() => void version.check()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("heph.bin1")) {
        void version.check();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("heph.v1.lsp.restart", async () => {
      trackFeature("restart_language_server", "command");
      try {
        await lsp.restart();
        vscode.window.showInformationMessage("heph: language server restarted");
      } catch (err) {
        await reportFailure("heph: failed to restart language server", err);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(COPY_TARGET_ADDRESS, (uri?: vscode.Uri, from?: unknown) => {
      // The explorer also passes its selection, an array; our own lens says so.
      const menu = Array.isArray(from) ? "explorer_menu" : from === LENS ? "lens" : "editor_menu";
      trackFeature("copy_target_address", menuOrCommand(uri, menu));
      return picker.run("copy", uri);
    }),
    vscode.commands.registerCommand(INSPECT_COMMAND, (uri?: vscode.Uri) => {
      trackFeature("pick_inspect_target", menuOrCommand(uri, "menu"));
      return picker.run("inspect", uri);
    }),
    vscode.commands.registerCommand(TARGETS_COMMAND, async (args: unknown) => {
      const targets = parseTargets(args);
      if (targets) {
        await picker.inspectFrom(targets.items, vscode.Uri.parse(targets.uri), "lens");
      }
    }),
    vscode.commands.registerCommand(COPY_COMMAND, (addr: string) => {
      trackFeature("copy_address", "lens");
      return copyAddress(addr);
    }),
    vscode.commands.registerCommand(PICK_COMMAND, (items: AddrItem[]) => {
      trackFeature("pick_address", "lens");
      return picker.pickFrom(items);
    })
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

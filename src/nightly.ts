import * as vscode from "vscode";

// The Marketplace has two builds of this extension, the mainline one and
// heph (Nightly), which contribute the same commands: with both running, the
// second to start fails on the first command it registers. VS Code lets an
// extension neither declare a conflict nor disable another, so the nightly
// stands down while mainline is enabled. Not the other way round: mainline
// releases older than this file know nothing of the nightly.
export const MAINLINE_ID = "hephbuild.heph";
export const NIGHTLY_ID = "hephbuild.heph-nightly";

// Whether the extension `id` has to leave the work to mainline. `isEnabled`
// says whether an extension is installed and enabled.
export function mustStandDown(id: string, isEnabled: (id: string) => boolean): boolean {
  return id.toLowerCase() === NIGHTLY_ID && isEnabled(MAINLINE_ID);
}

// `getExtension` does not return disabled extensions.
const isEnabled = (id: string) => vscode.extensions.getExtension(id) !== undefined;

// Runs `start`, at once or, for a nightly beside an enabled mainline, when
// mainline goes away.
export function startUnlessMainline(context: vscode.ExtensionContext, start: () => void): void {
  const id = context.extension.id;
  if (id.toLowerCase() !== NIGHTLY_ID) {
    start();
    return;
  }

  let started = false;
  const check = () => {
    const standDown = mustStandDown(id, isEnabled);
    if (!standDown && !started) {
      started = true;
      start();
    } else if (standDown && !started) {
      void warnInactive();
    } else if (standDown) {
      // Mainline arrived while the nightly runs, and cannot start beside it.
      void warnReload();
    }
  };

  let mainline = isEnabled(MAINLINE_ID);
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      if (isEnabled(MAINLINE_ID) !== mainline) {
        mainline = !mainline;
        check();
      }
    })
  );
  check();
}

async function warnInactive(): Promise<void> {
  const show = "Show Extensions";
  const choice = await vscode.window.showWarningMessage(
    "heph and heph (Nightly) are both enabled. heph (Nightly) stays inactive until you disable or uninstall heph.",
    show
  );
  if (choice === show) {
    await vscode.commands.executeCommand("workbench.extensions.search", "@installed heph");
  }
}

async function warnReload(): Promise<void> {
  const reload = "Reload Window";
  const choice = await vscode.window.showWarningMessage(
    "heph was enabled beside heph (Nightly), and only one can run. Reload the window to use heph, or disable it to keep the nightly.",
    reload
  );
  if (choice === reload) {
    await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }
}

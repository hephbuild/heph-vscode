import * as vscode from "vscode";
import { randomUUID } from "crypto";
import net = require("net");
import { Row, attachPlan, commandLine, debugArgv, parseRow, runKey } from "./rows";

// Runs what a button says (`heph.run`), by the rules its row comes with:
//
// - The row's `argv` is run as given, from the row's `cwd`, in a visible
//   terminal (a VS Code task) the user can stop. argv[0] is the heph that
//   answered; no environment is set and no argv is added, with one
//   exception:
// - Debug (a row with `debug`): pick a free port N, run the argv with
//   `--param <port_param>=N`, wait until 127.0.0.1:N accepts a connection
//   (no timeout: heph may build first; the wait ends when the run exits),
//   then attach with the configuration for `debug.protocol`. Ending the
//   debug session stops the run, and the run exiting ends the session.
//
// It never signals anything it did not start.

export const TASK_TYPE = "heph-run";
export const DEBUG_TYPE = "heph";
const LAST_KEY = "heph.v1.lastRun";
export const HAS_LAST_CONTEXT = "heph.v1.actions.hasLast";

interface Running {
  // The run's exit code; `undefined` when it was stopped or never started.
  done: Promise<number | undefined>;
  stop(): void;
}

export class RowRunner implements vscode.Disposable, vscode.DebugAdapterDescriptorFactory {
  private readonly running = new Map<string, Running>();
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly state: vscode.Memento,
    private readonly output: vscode.OutputChannel
  ) {
    this.disposables = [vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, this)];
    void vscode.commands.executeCommand("setContext", HAS_LAST_CONTEXT, !!this.last());
  }

  // The last row run, as it was clicked; a row of another shape (an older
  // version of the extension stored it) is none.
  last(): Row | undefined {
    return parseRow(this.state.get<unknown>(LAST_KEY));
  }

  rerunLast(): Promise<number | undefined> {
    const last = this.last();
    if (!last) {
      void vscode.window.showInformationMessage("heph: nothing has run yet.");
      return Promise.resolve(undefined);
    }
    return this.run(last);
  }

  // Runs `row` and resolves with its exit code once it ends (`undefined` when
  // stopped, refused or never started). `token` stops it.
  async run(row: Row, token?: vscode.CancellationToken): Promise<number | undefined> {
    const key = runKey(row);
    const existing = this.running.get(key);
    if (existing) {
      const restart = "Restart";
      const choice = await vscode.window.showInformationMessage(
        `heph: ${row.title} (${row.addr}) is already running.`,
        restart
      );
      if (choice !== restart) {
        return undefined;
      }
      existing.stop();
      await existing.done;
    }

    await this.state.update(LAST_KEY, row);
    void vscode.commands.executeCommand("setContext", HAS_LAST_CONTEXT, true);

    const running = row.debug ? await this.debug(row) : await this.startTask(row, row.argv);
    if (!running) {
      return undefined;
    }
    this.running.set(key, running);
    const sub = token?.onCancellationRequested(() => running.stop());
    if (token?.isCancellationRequested) {
      running.stop();
    }
    try {
      return await running.done;
    } finally {
      sub?.dispose();
      if (this.running.get(key) === running) {
        this.running.delete(key);
      }
    }
  }

  private async startTask(row: Row, argv: string[]): Promise<Running> {
    this.output.appendLine(`heph: ${row.title}: (cd ${row.cwd} && ${commandLine(argv)})`);
    const runId = randomUUID();
    const definition = { type: TASK_TYPE, addr: row.addr, runId };
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(row.cwd));
    const task = new vscode.Task(
      definition,
      folder ?? vscode.TaskScope.Workspace,
      `${row.title} · ${row.addr}`,
      "heph",
      new vscode.ProcessExecution(argv[0], argv.slice(1), { cwd: row.cwd }),
      []
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Shared,
      clear: true,
      focus: false,
      echo: true,
    };

    const ours = (e: { execution: vscode.TaskExecution }) => e.execution.task.definition.runId === runId;
    let finish: (code: number | undefined) => void = () => undefined;
    const done = new Promise<number | undefined>((resolve) => (finish = resolve));
    // Subscribed before the task starts: a quick one can end before
    // executeTask resolves.
    const subs = [
      vscode.tasks.onDidEndTaskProcess((e) => ours(e) && finish(e.exitCode)),
      vscode.tasks.onDidEndTask((e) => ours(e) && finish(undefined)),
    ];
    void done.finally(() => subs.forEach((s) => s.dispose()));

    let execution: vscode.TaskExecution;
    try {
      execution = await vscode.tasks.executeTask(task);
    } catch (err) {
      finish(undefined);
      void vscode.window.showErrorMessage(`heph: could not start ${row.title}: ${err instanceof Error ? err.message : err}`);
      return { done, stop: () => undefined };
    }
    return { done, stop: () => execution.terminate() };
  }

  private async debug(row: Row): Promise<Running | undefined> {
    const protocol = row.debug!.protocol;
    // Checked before anything runs: no point building for a debugger that
    // cannot attach.
    const probe = attachPlan(protocol, 0);
    if (!probe) {
      void vscode.window.showErrorMessage(
        `heph: ${row.title} (${row.addr}) uses debug protocol "${protocol}", which this version of the extension cannot attach to. ` +
          `Run it with \`heph run --param ${row.debug!.port_param}=<port> ${row.addr}\` and attach yourself.`
      );
      return undefined;
    }
    if (probe.extension && !vscode.extensions.getExtension(probe.extension.id)) {
      const install = "Install";
      const choice = await vscode.window.showErrorMessage(
        `heph: debugging ${protocol} needs the ${probe.extension.name} extension (${probe.extension.id}).`,
        install
      );
      if (choice === install) {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", probe.extension.id);
      }
      return undefined;
    }

    const port = await freePort();
    const run = await this.startTask(row, debugArgv(row, port));
    let exited = false;
    let session: vscode.DebugSession | undefined;
    void run.done.then(() => {
      exited = true;
      if (session) {
        void vscode.debug.stopDebugging(session);
      }
    });

    void (async () => {
      const listening = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `heph: ${row.title}: waiting for the debug server on 127.0.0.1:${port}`,
          cancellable: true,
        },
        (_progress, token) => waitForPort(port, run.done, token)
      );
      if (!listening) {
        if (exited) {
          void vscode.window.showWarningMessage(
            `heph: ${row.title} exited before its debug server listened on 127.0.0.1:${port}; see its terminal.`
          );
        } else {
          run.stop();
        }
        return;
      }
      const runId = randomUUID();
      const config = { ...attachPlan(protocol, port)!.config, name: `heph: ${row.title}`, hephRunId: runId };
      const subs = [
        vscode.debug.onDidStartDebugSession((s) => {
          if (s.configuration.hephRunId === runId) {
            session = s;
            if (exited) {
              void vscode.debug.stopDebugging(s);
            }
          }
        }),
        vscode.debug.onDidTerminateDebugSession((s) => {
          if (s.configuration.hephRunId === runId) {
            run.stop();
          }
        }),
      ];
      void run.done.finally(() => subs.forEach((s) => s.dispose()));
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(row.cwd));
      const ok = await vscode.debug.startDebugging(folder, config);
      if (!ok) {
        run.stop();
      }
    })();
    return run;
  }

  // The `heph` debug type: a DAP server on a port (`debug.protocol: dap`).
  createDebugAdapterDescriptor(session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    const adapter = session.configuration.hephAdapter as { port?: number } | undefined;
    if (adapter?.port) {
      return new vscode.DebugAdapterServer(adapter.port, "127.0.0.1");
    }
    throw new Error("heph debug sessions are started from heph's debug buttons, not from launch.json");
  }

  dispose(): void {
    for (const r of this.running.values()) {
      r.stop();
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// Until the port accepts a connection (true), or the run ends or the user
// cancels (false). No overall timeout: heph may be building the closure.
export async function waitForPort(
  port: number,
  ended: Promise<unknown>,
  token: vscode.CancellationToken
): Promise<boolean> {
  let over = false;
  void ended.then(() => (over = true));
  while (!over && !token.isCancellationRequested) {
    if (await canConnect(port)) {
      return !over;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

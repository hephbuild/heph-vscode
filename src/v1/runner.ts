import * as vscode from "vscode";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import {
  Endpoint,
  Prepared,
  Row,
  attachPlan,
  commandLine,
  debuggable,
  endpointArgv,
  isDebugRow,
  parsePrepared,
  parseRow,
  runKey,
} from "./rows";
import { canTellListening, freePorts, waitUntilReady } from "./ports";

// Runs what a button says (`heph.run`), by the rules its row comes with:
//
// - The row's `argv` is run as given, from the row's `cwd`, in a visible
//   terminal (a VS Code task) the user can stop. argv[0] is the heph that
//   answered; no environment is set and no argv is added, with one
//   exception:
// - Debug (a row with an endpoint whose protocol label the extension knows;
//   the endpoints spec's client steps):
//   1. a free port for every endpoint and a fresh invocation ID;
//   2. the prepare step, `<argv> --endpoint <name>=P… --invocation ID
//      --prepare --json`, in the background with its progress in a
//      notification: it builds everything, so failures show before any debug
//      session, and says where the sandbox and the program will be;
//   3. the same argv without `--prepare --json`, in the terminal; a cache
//      hit, so the target starts at once;
//   4. wait for the debug server the way its label allows (no timeout; the
//      wait ends when the run exits), then attach with the label's
//      configuration, filled from step 2. Ending the debug session stops the
//      run, and the run exiting ends the session.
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

    const running = isDebugRow(row) ? await this.debug(row) : await this.startTask(row, row.argv);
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

  // The endpoint a Debug click attaches to: the row's one, or the user's
  // pick when it serves several.
  private async pickEndpoint(row: Row): Promise<Endpoint | undefined> {
    const candidates = debuggable(row);
    if (candidates.length <= 1) {
      return candidates[0];
    }
    const picked = await vscode.window.showQuickPick(
      candidates.map((e) => ({ label: e.name, description: e.protocol, endpoint: e })),
      { placeHolder: `heph: ${row.title}: which endpoint to attach to?` }
    );
    return picked?.endpoint;
  }

  private async debug(row: Row): Promise<Running | undefined> {
    const endpoint = await this.pickEndpoint(row);
    if (!endpoint) {
      return undefined;
    }
    // Checked before anything runs: no point building for a debugger that
    // cannot attach.
    const plan = attachPlan(endpoint.protocol, endpoint.port)!;
    if (plan.extension && !vscode.extensions.getExtension(plan.extension.id)) {
      const install = "Install";
      const choice = await vscode.window.showErrorMessage(
        `heph: debugging ${endpoint.protocol} needs the ${plan.extension.name} extension (${plan.extension.id}).`,
        install
      );
      if (choice === install) {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", plan.extension.id);
      }
      return undefined;
    }
    if (plan.ready === "listen" && !canTellListening()) {
      void vscode.window.showErrorMessage(
        `heph: a ${endpoint.protocol} server serves one session, so the extension waits for it without connecting, ` +
          `which it cannot do on ${process.platform}. Run \`${commandLine(row.argv)}\` and attach yourself.`
      );
      return undefined;
    }

    const picked = await freePorts(row.endpoints.length);
    const ports: Record<string, number> = {};
    row.endpoints.forEach((e, i) => (ports[e.name] = picked[i]));
    const port = ports[endpoint.name];
    const invocation = newInvocationId();

    const prepared = await this.prepare(row, endpointArgv(row, ports, invocation, true));
    if (!prepared) {
      return undefined;
    }
    const prep = prepared.endpoints.find((e) => e.name === endpoint.name);

    const run = await this.startTask(row, endpointArgv(row, ports, invocation, false));
    let exited = false;
    let session: vscode.DebugSession | undefined;
    void run.done.then(() => {
      exited = true;
      if (session) {
        void vscode.debug.stopDebugging(session);
      }
    });

    void (async () => {
      const ready = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `heph: ${row.title}: waiting for the ${endpoint.protocol} server on 127.0.0.1:${port}`,
          cancellable: true,
        },
        (_progress, token) => waitUntilReady(port, plan.ready, run.done, token)
      );
      if (!ready) {
        if (exited) {
          void vscode.window.showWarningMessage(
            `heph: ${row.title} exited before its ${endpoint.protocol} server listened on 127.0.0.1:${port}; see its terminal.`
          );
        } else {
          run.stop();
        }
        return;
      }
      const runId = randomUUID();
      const config = { ...attachPlan(endpoint.protocol, port, prep)!.config, name: `heph: ${row.title}`, hephRunId: runId };
      this.output.appendLine(`heph: ${row.title}: attaching with ${JSON.stringify(config)}`);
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

  // The prepare step: builds what the run needs, in the background, and
  // answers the `PrepareEntry` record; `undefined` when it failed (said to
  // the user, with the log) or was cancelled. Its progress (heph's stderr)
  // goes to the log, and its last line to the notification.
  private prepare(row: Row, argv: string[]): Promise<Prepared | undefined> {
    this.output.appendLine(`heph: ${row.title}: (cd ${row.cwd} && ${commandLine(argv)})`);
    const fail = (message: string) => {
      const show = "Show Log";
      void vscode.window.showErrorMessage(message, show).then((c) => c === show && this.output.show(true));
    };
    return Promise.resolve(
      vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `heph: ${row.title}: building`, cancellable: true },
        (progress, token) =>
          new Promise<Prepared | undefined>((resolve) => {
            const proc = spawn(argv[0], argv.slice(1), { cwd: row.cwd, stdio: ["ignore", "pipe", "pipe"] });
            let stdout = "";
            let partial = "";
            proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
            proc.stderr.setEncoding("utf8").on("data", (d: string) => {
              this.output.append(d);
              const lines = (partial + d).split(/\r\n|\r|\n/);
              partial = lines.pop() ?? "";
              const last = lines.map(stripAnsi).filter((l) => l.trim()).pop();
              if (last) {
                progress.report({ message: last.trim().slice(0, 120) });
              }
            });
            const sub = token.onCancellationRequested(() => proc.kill("SIGINT"));
            proc.on("error", (err) => {
              sub.dispose();
              fail(`heph: ${row.title}: could not start heph: ${err.message}`);
              resolve(undefined);
            });
            proc.on("close", (code, signal) => {
              sub.dispose();
              if (token.isCancellationRequested) {
                resolve(undefined);
                return;
              }
              if (code !== 0) {
                fail(`heph: ${row.title}: the build before debugging failed (${code !== null ? `exit ${code}` : signal}).`);
                resolve(undefined);
                return;
              }
              let prepared: Prepared | undefined;
              try {
                prepared = parsePrepared(JSON.parse(stdout));
              } catch {
                prepared = undefined;
              }
              if (!prepared) {
                this.output.appendLine(`heph: unexpected --prepare output: ${stdout}`);
                fail(`heph: ${row.title}: heph's \`--prepare --json\` output is not what this extension reads. Is heph older than endpoints?`);
              }
              resolve(prepared);
            });
          })
      )
    );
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

// A fresh `--invocation` ID: `[a-z0-9_-]{1,64}`, lowercase.
export function newInvocationId(): string {
  return `vsc-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

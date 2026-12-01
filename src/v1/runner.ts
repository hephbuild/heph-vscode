import * as vscode from "vscode";
import { ChildProcess, spawn } from "child_process";
import { randomUUID } from "crypto";
import net = require("net");
import {
  Runnable,
  attachPlan,
  commandText,
  fillPort,
  runKey,
  stdioSpeaksDap,
} from "./actions";
import { bin } from "./bin";

// Runs what a button says, by the rules the language server's rows come with:
//
// - The row's `command` is run as given, in a visible terminal (a VS Code
//   task) the user can stop: no argv added, no environment set on the heph
//   process (`--force` and `--env K=V` are already in it when needed). The
//   one exception: `heph` as the program is the heph this extension runs
//   (`heph.bin1`), the one that served the row, rather than whichever `heph`
//   is first on PATH.
// - `{port}` is filled in the `port_slots` elements only.
// - Debug over TCP: free port, run, wait (no short timeout: heph may build
//   first) until 127.0.0.1:port accepts a connection or the run exits, then
//   attach with the configuration for `debug.protocol`. Ending the debug
//   session stops the run, and the run exiting ends the session.
// - Debug over stdio: the command (it carries `--raw`) is the debug adapter;
//   VS Code speaks DAP over its stdin/stdout, its stderr goes to the debug
//   console.

export const TASK_TYPE = "heph-action";
export const DEBUG_TYPE = "heph";
const LAST_KEY = "heph.v1.lastAction";
export const HAS_LAST_CONTEXT = "heph.v1.actions.hasLast";

interface Running {
  // The run's exit code; `undefined` when it was stopped or never started.
  done: Promise<number | undefined>;
  stop(): void;
}

interface StdioSpec {
  argv: string[];
  cwd: string | undefined;
  onExit(code: number | undefined): void;
}

interface LastAction {
  runnable: Runnable;
  folder?: string;
}

export function resolveArgv(command: string[]): string[] {
  return command[0] === "heph" ? [bin(), ...command.slice(1)] : command.slice();
}

function folderCwd(folder: vscode.WorkspaceFolder | undefined): string | undefined {
  return (folder ?? vscode.workspace.workspaceFolders?.[0])?.uri.fsPath;
}

export class ActionRunner implements vscode.Disposable, vscode.DebugAdapterDescriptorFactory {
  private readonly running = new Map<string, Running>();
  private readonly stdio = new Map<string, StdioSpec>();
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly state: vscode.Memento,
    private readonly output: vscode.OutputChannel
  ) {
    this.disposables = [vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, this)];
    void vscode.commands.executeCommand("setContext", HAS_LAST_CONTEXT, !!this.last());
  }

  last(): LastAction | undefined {
    return this.state.get<LastAction>(LAST_KEY);
  }

  rerunLast(): Promise<number | undefined> {
    const last = this.last();
    if (!last) {
      void vscode.window.showInformationMessage("heph: nothing has run yet.");
      return Promise.resolve(undefined);
    }
    const folder = last.folder
      ? vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(last.folder))
      : undefined;
    return this.run(last.runnable, folder);
  }

  // Runs `r` and resolves with its exit code once it ends (`undefined` when
  // stopped, refused or never started). `token` stops it.
  async run(
    r: Runnable,
    folder: vscode.WorkspaceFolder | undefined,
    token?: vscode.CancellationToken
  ): Promise<number | undefined> {
    const key = runKey(r);
    const existing = this.running.get(key);
    if (existing) {
      const restart = "Restart";
      const choice = await vscode.window.showInformationMessage(
        `heph: ${r.label} (${r.addr}) is already running.`,
        restart
      );
      if (choice !== restart) {
        return undefined;
      }
      existing.stop();
      await existing.done;
    }

    await this.state.update(LAST_KEY, { runnable: r, folder: folder?.uri.toString() } satisfies LastAction);
    void vscode.commands.executeCommand("setContext", HAS_LAST_CONTEXT, true);
    this.output.appendLine(`heph: ${r.label}: ${commandText(r)}`);

    let running: Running | undefined;
    if (r.action === "debug") {
      running = r.debug?.transport === "stdio" ? await this.debugStdio(r, folder) : await this.debugTcp(r, folder);
    } else {
      running = await this.startTask(r, resolveArgv(r.command), folder);
    }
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

  private async startTask(
    r: Runnable,
    argv: string[],
    folder: vscode.WorkspaceFolder | undefined
  ): Promise<Running> {
    const runId = randomUUID();
    const definition = { type: TASK_TYPE, addr: r.addr, action: r.action, runId };
    const task = new vscode.Task(
      definition,
      folder ?? vscode.TaskScope.Workspace,
      `${r.label} · ${r.addr}`,
      "heph",
      new vscode.ProcessExecution(argv[0], argv.slice(1), { cwd: folderCwd(folder) }),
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
      void vscode.window.showErrorMessage(`heph: could not start ${r.label}: ${err instanceof Error ? err.message : err}`);
      return { done, stop: () => undefined };
    }
    return { done, stop: () => execution.terminate() };
  }

  private async debugTcp(r: Runnable, folder: vscode.WorkspaceFolder | undefined): Promise<Running | undefined> {
    const debug = r.debug;
    if (!debug) {
      void vscode.window.showErrorMessage(`heph: ${r.label} (${r.addr}) is a debug action without debug settings.`);
      return undefined;
    }
    // Checked before anything runs: no point building for a debugger that
    // cannot attach.
    const probe = attachPlan(debug, 0);
    if (!probe) {
      void vscode.window.showErrorMessage(
        `heph: ${r.label} (${r.addr}) uses debug protocol "${debug.protocol}", which this version of the extension does not know.`
      );
      return undefined;
    }
    if (probe.extension && !vscode.extensions.getExtension(probe.extension.id)) {
      const install = "Install";
      const choice = await vscode.window.showErrorMessage(
        `heph: debugging ${debug.protocol} needs the ${probe.extension.name} extension (${probe.extension.id}).`,
        install
      );
      if (choice === install) {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", probe.extension.id);
      }
      return undefined;
    }

    const port = await freePort();
    const run = await this.startTask(r, resolveArgv(fillPort(r.command, r.port_slots, port)), folder);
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
          title: `heph: ${r.label}: waiting for the debug server on 127.0.0.1:${port}`,
          cancellable: true,
        },
        (_progress, token) => waitForPort(port, run.done, token)
      );
      if (!listening) {
        if (exited) {
          void vscode.window.showWarningMessage(
            `heph: ${r.label} exited before its debug server listened on 127.0.0.1:${port}; see its terminal.`
          );
        } else {
          run.stop();
        }
        return;
      }
      const runId = randomUUID();
      const config = { ...attachPlan(debug, port)!.config, name: `heph: ${r.label}`, hephRunId: runId };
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
      const ok = await vscode.debug.startDebugging(folder, config);
      if (!ok) {
        run.stop();
      }
    })();
    return run;
  }

  private async debugStdio(r: Runnable, folder: vscode.WorkspaceFolder | undefined): Promise<Running | undefined> {
    const protocol = r.debug?.protocol ?? "dap";
    if (!stdioSpeaksDap(protocol)) {
      void vscode.window.showErrorMessage(
        `heph: ${r.label} (${r.addr}) serves ${protocol} over stdio; VS Code can only speak the Debug Adapter Protocol there.`
      );
      return undefined;
    }
    const runId = randomUUID();
    let finish: (code: number | undefined) => void = () => undefined;
    const done = new Promise<number | undefined>((resolve) => (finish = resolve));
    let exitCode: number | undefined;
    this.stdio.set(runId, {
      argv: resolveArgv(r.command),
      cwd: folderCwd(folder),
      onExit: (code) => (exitCode = code),
    });
    let session: vscode.DebugSession | undefined;
    const subs = [
      vscode.debug.onDidStartDebugSession((s) => {
        if (s.configuration.hephRunId === runId) {
          session = s;
        }
      }),
      vscode.debug.onDidTerminateDebugSession((s) => {
        if (s.configuration.hephRunId === runId) {
          finish(exitCode);
        }
      }),
    ];
    void done.finally(() => {
      subs.forEach((s) => s.dispose());
      this.stdio.delete(runId);
    });
    const ok = await vscode.debug.startDebugging(folder, {
      type: DEBUG_TYPE,
      request: "launch",
      name: `heph: ${r.label}`,
      hephRunId: runId,
      hephAdapter: { stdio: true },
    });
    if (!ok) {
      finish(undefined);
    }
    return {
      done,
      stop: () => {
        if (session) {
          void vscode.debug.stopDebugging(session);
        }
      },
    };
  }

  // The `heph` debug type: a DAP server on a port (`debug.protocol: dap`
  // over TCP), or a row's command speaking DAP over stdio.
  createDebugAdapterDescriptor(session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    const adapter = session.configuration.hephAdapter as { port?: number; stdio?: boolean } | undefined;
    if (adapter?.port) {
      return new vscode.DebugAdapterServer(adapter.port, "127.0.0.1");
    }
    const spec = this.stdio.get(session.configuration.hephRunId as string);
    if (adapter?.stdio && spec) {
      return new vscode.DebugAdapterInlineImplementation(new StdioAdapter(spec));
    }
    throw new Error("heph debug sessions are started from heph's run and debug buttons, not from launch.json");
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

// A DAP adapter that is a child process speaking DAP on stdin/stdout:
// `heph run --raw` guarantees stdout carries only the tool's bytes. Its
// stderr becomes output events, which VS Code prints in the debug console.
class StdioAdapter implements vscode.DebugAdapter {
  private readonly sent = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.sent.event;
  private readonly proc: ChildProcess;
  private buf = Buffer.alloc(0);
  private ended = false;

  constructor(spec: StdioSpec) {
    this.proc = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout!.on("data", (chunk: Buffer) => this.read(chunk));
    this.proc.stderr!.setEncoding("utf8").on("data", (text: string) => this.event("output", { category: "stderr", output: text }));
    this.proc.on("error", (err) => {
      this.event("output", { category: "stderr", output: `heph: could not start ${spec.argv[0]}: ${err.message}\n` });
      this.end(spec, undefined);
    });
    this.proc.on("exit", (code) => this.end(spec, code ?? undefined));
  }

  private end(spec: StdioSpec, code: number | undefined): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    spec.onExit(code);
    if (code) {
      this.event("output", { category: "console", output: `heph: the debug adapter exited with code ${code}\n` });
    }
    this.event("terminated", {});
  }

  private event(event: string, body: unknown): void {
    this.sent.fire({ seq: 0, type: "event", event, body } as vscode.DebugProtocolMessage);
  }

  private read(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const sep = this.buf.indexOf("\r\n\r\n");
      if (sep < 0) {
        return;
      }
      const header = this.buf.subarray(0, sep).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      const start = sep + 4;
      if (!m) {
        this.buf = this.buf.subarray(start);
        continue;
      }
      const len = Number(m[1]);
      if (this.buf.length < start + len) {
        return;
      }
      const body = this.buf.subarray(start, start + len).toString("utf8");
      this.buf = this.buf.subarray(start + len);
      try {
        this.sent.fire(JSON.parse(body) as vscode.DebugProtocolMessage);
      } catch {
        // Not JSON: nothing VS Code could use.
      }
    }
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    if (this.ended || !this.proc.stdin?.writable) {
      return;
    }
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }

  dispose(): void {
    if (!this.ended) {
      this.proc.kill();
    }
    this.sent.dispose();
  }
}

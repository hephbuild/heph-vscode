import * as vscode from "vscode";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import fs = require("fs");
import os = require("os");
import path = require("path");
import {
  DebuggerExtension,
  Endpoint,
  Prepared,
  PreparedEndpoint,
  Row,
  attachPlan,
  earlyExit,
  commandLine,
  debuggable,
  endpointArgv,
  isDebugRow,
  parsePrepared,
  parseRow,
  runKey,
  withHeader,
} from "./rows";
import { z } from "zod";
import { canTellListening, freePorts, waitUntilReady } from "./ports";

// Runs what a button says (`heph.run`), by the rules its row comes with:
//
// - The row's `argv` is run as given, from the row's `cwd`, in a visible
//   terminal (a VS Code task) the user can stop, under a header saying which
//   row runs (printed by a shell that then execs the argv). argv[0] is the heph that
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
//      run (after a moment to exit by itself), and the run exiting ends the
//      session. A run that exits before its server is ready is retried from
//      step 1 with new ports and a new ID, three tries in all, unless its
//      `--json-out` file says heph failed before the entrypoint ran.
//
// It never signals anything it did not start.

export const TASK_TYPE = "heph-run";
export const DEBUG_TYPE = "heph";
const LAST_KEY = "heph.v1.lastRun";
export const HAS_LAST_CONTEXT = "heph.v1.actions.hasLast";
// How long a debug run may take to exit by itself once its session ended.
const STOP_GRACE_MS = 2000;
// How many times a Debug click starts a run whose server never listened.
const DEBUG_TRIES = 3;
// How long a debugger's extension may take to activate.
const ACTIVATE_TIMEOUT_MS = 30_000;

// What to tell the user when `ext`, installed, is not active: it registers
// its debug type when it activates, so VS Code cannot start a session of it.
export function notActiveMessage(ext: DebuggerExtension, why?: string): string {
  return (
    `VS Code's ${ext.name} extension (${ext.id}) is not active${why ? ` (${why})` : ""}; ` +
    `see Output → ${ext.output ?? ext.name}.`
  );
}

// Activates the installed extension `ext`, the way a debug session of its
// type would; `undefined` once it is active, else why it is not. Its own
// activation failure is reported nowhere else.
export async function activateDebugger(ext: DebuggerExtension): Promise<string | undefined> {
  const e = vscode.extensions.getExtension(ext.id);
  if (!e) {
    return `VS Code's ${ext.name} extension (${ext.id}) is not installed.`;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(`still activating after ${ACTIVATE_TIMEOUT_MS / 1000} s`), ACTIVATE_TIMEOUT_MS);
    });
    const late = await Promise.race([Promise.resolve(e.activate()).then(() => undefined), timeout]);
    if (late) {
      return notActiveMessage(ext, late);
    }
  } catch (err) {
    return notActiveMessage(ext, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
  return e.isActive ? undefined : notActiveMessage(ext);
}

// One try of a Debug click: its run, and the port and paths to attach with.
interface Attempt {
  run: Running;
  port: number;
  prep: PreparedEndpoint | undefined;
  // The run's `--json-out` file, read when it exits before its server is
  // ready.
  jsonOut: string;
  exited: boolean;
  // The program's exit code as its debug session reported it (DAP's
  // `exited`): the run's own code is lost when a server that outlives the
  // program (delve with --accept-multiclient) has to be stopped.
  debuggeeExit?: number;
}

interface Running {
  // The run's exit code; `undefined` when it was stopped or never started.
  done: Promise<number | undefined>;
  stop(): void;
}

// The debug adapter protocol's `exited`: the debuggee's exit code.
const ExitedEvent = z.object({
  type: z.literal("event"),
  event: z.literal("exited"),
  body: z.object({ exitCode: z.number() }),
});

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
    const headed = process.platform !== "win32";
    const exec = headed ? withHeader(row, argv) : argv;
    const task = new vscode.Task(
      definition,
      folder ?? vscode.TaskScope.Workspace,
      `${row.title} · ${row.addr}`,
      "heph",
      new vscode.ProcessExecution(exec[0], exec.slice(1), { cwd: row.cwd }),
      []
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Shared,
      clear: true,
      focus: false,
      // VS Code's echo is wiped by the clear on a reused terminal; the
      // header replaces it where there is a /bin/sh.
      echo: !headed,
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
    if (plan.extension) {
      const problem = await activateDebugger(plan.extension);
      if (problem) {
        this.showError(`heph: cannot debug ${row.title}: ${problem}`);
        return undefined;
      }
    }
    if (plan.ready === "listen" && !canTellListening()) {
      void vscode.window.showErrorMessage(
        `heph: a ${endpoint.protocol} server serves one session, so the extension waits for it without connecting, ` +
          `which it cannot do on ${process.platform}. Run \`${commandLine(row.argv)}\` and attach yourself.`
      );
      return undefined;
    }

    // Each run's `--json-out` file, a fresh path per run (heph leaves the
    // path as it was when it refuses the command line), in a directory of
    // this click's, removed when it ends.
    let outDir: string;
    try {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), "heph-vscode-"));
    } catch (err) {
      this.showError(`heph: cannot debug ${row.title}: ${err instanceof Error ? err.message : err}`);
      return undefined;
    }
    const cleanup = () => fs.rmSync(outDir, { recursive: true, force: true });

    // Steps 1 to 3 with fresh ports and a fresh invocation ID.
    const launch = async (): Promise<Attempt | undefined> => {
      const picked = await freePorts(row.endpoints.length);
      const ports: Record<string, number> = {};
      row.endpoints.forEach((e, i) => (ports[e.name] = picked[i]));
      const invocation = newInvocationId();
      const prepared = await this.prepare(row, endpointArgv(row, ports, invocation, true));
      if (!prepared) {
        return undefined;
      }
      const jsonOut = path.join(outDir, `${invocation}.json`);
      const run = await this.startTask(row, endpointArgv(row, ports, invocation, false, jsonOut));
      const attempt: Attempt = {
        run,
        port: ports[endpoint.name],
        prep: prepared.endpoints.find((e) => e.name === endpoint.name),
        jsonOut,
        exited: false,
      };
      void run.done.then(() => (attempt.exited = true));
      return attempt;
    };

    let attempt = await launch();
    if (!attempt) {
      cleanup();
      return undefined;
    }
    // What `run` waits on: the last attempt's run, across retries.
    let current = attempt.run;
    let stopped = false;
    let finish: (code: number | undefined) => void = () => undefined;
    const done = new Promise<number | undefined>((resolve) => (finish = resolve));
    void done.finally(cleanup);

    void (async () => {
      // Step 4. A run that exits before its port is ready had its port or its
      // invocation ID taken, or its debugger failed to start: the spec's
      // client retries from step 1, a few times. Unless its `--json-out`
      // file says heph itself failed first, which a retry would repeat.
      for (let tries = 1; ; tries++) {
        const a: Attempt = attempt;
        current = a.run;
        if (stopped) {
          a.run.stop();
        }
        const ready = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `heph: ${row.title}: waiting for the ${endpoint.protocol} server on 127.0.0.1:${a.port}`,
            cancellable: true,
          },
          (_progress, token) => waitUntilReady(a.port, plan.ready, a.run.done, token)
        );
        if (ready) {
          this.attach(row, endpoint, a);
          const code = await a.run.done;
          finish(code ?? a.debuggeeExit);
          return;
        }
        if (!a.exited) {
          // The wait was cancelled.
          a.run.stop();
          finish(await a.run.done);
          return;
        }
        const code = await a.run.done;
        let file: string | undefined;
        try {
          file = fs.readFileSync(a.jsonOut, "utf8");
        } catch {
          // Never opened.
        }
        const why = earlyExit(file);
        if (!stopped && (why === "refused" || why === "heph_failed")) {
          void vscode.window.showWarningMessage(
            why === "refused"
              ? `heph: heph refused the run of ${row.title} (a heph without \`run --json-out\` is older than this extension); see its terminal.`
              : `heph: heph failed before it ran ${row.title}; see its terminal.`
          );
          finish(code);
          return;
        }
        if (stopped || tries >= DEBUG_TRIES) {
          if (!stopped) {
            void vscode.window.showWarningMessage(
              `heph: ${row.title} exited before its ${endpoint.protocol} server listened` +
                (tries > 1 ? `, ${tries} times` : "") +
                "; see its terminal."
            );
          }
          finish(code);
          return;
        }
        this.output.appendLine(
          why === "invocation_in_use"
            ? `heph: ${row.title}: its invocation ID is in use; retrying with a fresh one`
            : `heph: ${row.title}: exited before its server listened; retrying with new ports and a new invocation ID`
        );
        const next = await launch();
        if (!next) {
          finish(code);
          return;
        }
        attempt = next;
      }
    })();
    return {
      done,
      stop: () => {
        stopped = true;
        current.stop();
      },
    };
  }

  // Attaches to a run whose server is ready. Ending the session stops the
  // run, and the run exiting ends the session.
  private attach(row: Row, endpoint: Endpoint, a: Attempt): void {
    const runId = randomUUID();
    const config = { ...attachPlan(endpoint.protocol, a.port, a.prep)!.config, name: `heph: ${row.title}`, hephRunId: runId };
    this.output.appendLine(`heph: ${row.title}: attaching with ${JSON.stringify(config)}`);
    let session: vscode.DebugSession | undefined;
    const subs = [
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker: (s) =>
          s.configuration.hephRunId === runId
            ? {
                onDidSendMessage: (m: unknown) => {
                  const exited = ExitedEvent.safeParse(m).data;
                  if (exited) {
                    a.debuggeeExit = exited.body.exitCode;
                  }
                },
              }
            : undefined,
      }),
      vscode.debug.onDidStartDebugSession((s) => {
        if (s.configuration.hephRunId === runId) {
          session = s;
          if (a.exited) {
            void vscode.debug.stopDebugging(s);
          }
        }
      }),
      vscode.debug.onDidTerminateDebugSession((s) => {
        if (s.configuration.hephRunId === runId) {
          // A program that finished ends the session before its own exit
          // arrives: give it a moment to exit with its code, then stop a
          // server that outlives its client (delve with
          // --accept-multiclient).
          const timer = setTimeout(() => a.run.stop(), STOP_GRACE_MS);
          void a.run.done.finally(() => clearTimeout(timer));
        }
      }),
    ];
    void a.run.done.then(() => {
      subs.forEach((s) => s.dispose());
      if (session) {
        void vscode.debug.stopDebugging(session);
      }
    });
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(row.cwd));
    // A refused session stops the run, and says why: VS Code itself says
    // nothing when an extension asks.
    const refused = (err?: unknown) => {
      a.run.stop();
      const ext = attachPlan(endpoint.protocol, a.port)!.extension;
      const inactive = ext && !vscode.extensions.getExtension(ext.id)?.isActive;
      const why = inactive
        ? notActiveMessage(ext)
        : `VS Code did not start the \`${config.type}\` debug session` +
          (err === undefined ? "" : ` (${err instanceof Error ? err.message : err})`) +
          `; see the Debug Console${ext ? ` and Output → ${ext.output ?? ext.name}` : ""}.`;
      this.showError(`heph: could not attach to ${row.title}: ${why}`);
    };
    Promise.resolve(vscode.debug.startDebugging(folder, config)).then(
      (ok) => {
        if (!ok) {
          refused();
        }
      },
      (err) => refused(err ?? "failed")
    );
  }

  // An error with a button to this extension's log.
  private showError(message: string): void {
    this.output.appendLine(message);
    const show = "Show Log";
    void vscode.window.showErrorMessage(message, show).then((c) => c === show && this.output.show(true));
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

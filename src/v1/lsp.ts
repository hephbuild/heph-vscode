import * as vscode from "vscode";
import {
  BaseLanguageClient,
  CloseAction,
  ErrorAction,
  ErrorHandler,
  LanguageClientOptions,
} from "vscode-languageclient";
import { HephActivity } from "./activity";
import { HephHost } from "./host";

// The heph CLI hosts the language server, speaking LSP over stdio:
// `heph tool build-lsp`.
const LSP_ARGS = ["tool", "build-lsp"];

export class HephLanguageClient {
  private client: BaseLanguageClient | undefined;
  // Serializes start/stop/restart so a second restart can't race a start that
  // is still tearing down a failed client.
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly activity: HephActivity,
    private readonly host: HephHost
  ) {}

  // The default error handler restarts the server up to 4 times on crash and
  // force-logs each failure to the extension host. For a server that dies
  // during startup that turns into a noisy retry storm, so opt out entirely:
  // a manual restart is the only retry. `handled: true` stops the client from
  // logging its own error on top of ours.
  private errorHandler(): ErrorHandler {
    return {
      error: () => ({ action: ErrorAction.Shutdown, handled: true }),
      closed: () => ({ action: CloseAction.DoNotRestart, handled: true }),
    };
  }

  private buildClient(): BaseLanguageClient {
    const clientOptions: LanguageClientOptions = {
      documentSelector: [{ language: "hephbuild" }],
      outputChannel: this.output,
      errorHandler: this.errorHandler(),
      // Disable the built-in crash-restart counter; we restart manually only.
      connectionOptions: { maxRestartCount: 0 },
      // Swallow the client's default "initialization failed" popup; we surface
      // our own message with a pointer to the output channel instead.
      initializationFailedHandler: () => false,
      // Document symbols are requested automatically (outline, breadcrumbs,
      // sticky scroll, the copy-address lenses), and each makes heph list the
      // document's targets: they go through the activity, which shows them
      // and pauses them.
      middleware: {
        provideDocumentSymbols: (document, token, next) => {
          if (this.activity.paused) {
            return [];
          }
          return this.activity.track(
            `targets of ${vscode.workspace.asRelativePath(document.uri)}`,
            { auto: true, token },
            async (t) => (await next(document, t)) ?? undefined
          );
        },
      },
      synchronize: {
        fileEvents: vscode.workspace.createFileSystemWatcher("**/BUILD*"),
      },
    };

    return this.host.createLanguageClient(
      "hephLsp",
      "heph Language Server",
      LSP_ARGS,
      clientOptions
    );
  }

  // The client to send requests through, running or still starting (a
  // request then waits for the start). There is none after a failed start,
  // until `heph.v1.lsp.restart`.
  requestClient(): BaseLanguageClient {
    if (!this.client) {
      throw new Error(
        'heph language server is not running; run "heph: restart language server"'
      );
    }
    return this.client;
  }

  start(): Promise<void> {
    return this.enqueue(() => this.doStart());
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.doStop());
  }

  async restart(): Promise<void> {
    return this.enqueue(async () => {
      await this.doStop();
      await this.doStart();
    });
  }

  // Run `fn` after any in-flight start/stop/restart settles, so operations
  // never overlap. Errors propagate to the caller but don't poison the queue.
  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.pending.then(fn, fn);
    this.pending = run.catch(() => undefined);
    return run;
  }

  private async doStart(): Promise<void> {
    if (this.client) {
      return;
    }
    const client = this.buildClient();
    this.client = client;
    try {
      await client.start();
    } catch (err) {
      // A failed start leaves the client in the `startFailed` state, where
      // stop() throws. Drop it so the next start() rebuilds from scratch.
      this.client = undefined;
      await client.dispose().catch(() => undefined);
      throw new LspStartError(`${this.host.describe()} ${LSP_ARGS.join(" ")}`, err);
    }
  }

  private async doStop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) {
      return;
    }
    // stop() is only valid while starting/running; otherwise dispose to be safe.
    if (client.needsStop()) {
      await client.stop().catch(() => undefined);
    } else {
      await client.dispose().catch(() => undefined);
    }
  }
}

// Wraps the underlying start failure with a stable, user-readable message.
export class LspStartError extends Error {
  constructor(command: string, readonly cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`heph language server failed to start (\`${command}\`): ${detail}`);
    this.name = "LspStartError";
  }
}

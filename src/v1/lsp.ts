import * as vscode from "vscode";
import {
  CloseAction,
  ErrorAction,
  ErrorHandler,
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from "vscode-languageclient/node";
import {
  CallHierarchyPrepareRequest,
  CodeActionRequest,
  CodeLensRefreshRequest,
  CodeLensRequest,
  CompletionRequest,
  DeclarationRequest,
  DefinitionRequest,
  DocumentColorRequest,
  DocumentDiagnosticRequest,
  DocumentFormattingRequest,
  DocumentHighlightRequest,
  DocumentLinkRequest,
  DocumentOnTypeFormattingRequest,
  DocumentRangeFormattingRequest,
  DocumentSelector,
  DocumentSymbolRequest,
  FoldingRangeRequest,
  HoverRequest,
  ImplementationRequest,
  InlayHintRequest,
  InlineValueRequest,
  LinkedEditingRangeRequest,
  ReferencesRequest,
  RenameRequest,
  SelectionRangeRequest,
  SemanticTokensRegistrationType,
  ServerCapabilities,
  SignatureHelpRequest,
  TypeDefinitionRequest,
  TypeHierarchyPrepareRequest,
} from "vscode-languageclient/node";
import type { CodeLensProviderShape } from "vscode-languageclient/lib/common/codeLens";
import { bin } from "./bin";
import { HephActivity } from "./activity";
import { inspectLens } from "./inspect";
import { Row, lensTitle, parseRow, rowTargets, rowTooltip } from "./rows";
import { trackFeatureOnce } from "../telemetry";

// The heph CLI hosts the language server, speaking LSP over stdio:
// `heph tool build-lsp`.
const LSP_ARGS = ["tool", "build-lsp"];

export const RUN_COMMAND = "heph.run";
const LENS_SETTING = "heph.v1.actions.codelens";

const BUILD_SELECTOR: DocumentSelector = [{ language: "hephbuild" }];

// Every language feature but document sync and code lenses: these stay on
// BUILD files, whatever the client syncs.
const BUILD_ONLY: string[] = [
  CompletionRequest.method,
  HoverRequest.method,
  SignatureHelpRequest.method,
  DefinitionRequest.method,
  ReferencesRequest.method,
  DocumentHighlightRequest.method,
  CodeActionRequest.method,
  DocumentFormattingRequest.method,
  DocumentRangeFormattingRequest.method,
  DocumentOnTypeFormattingRequest.method,
  RenameRequest.method,
  DocumentSymbolRequest.method,
  DocumentLinkRequest.method,
  DocumentColorRequest.method,
  DeclarationRequest.method,
  FoldingRangeRequest.method,
  ImplementationRequest.method,
  SelectionRangeRequest.method,
  TypeDefinitionRequest.method,
  CallHierarchyPrepareRequest.method,
  SemanticTokensRegistrationType.method,
  LinkedEditingRangeRequest.method,
  TypeHierarchyPrepareRequest.method,
  InlineValueRequest.method,
  InlayHintRequest.method,
  DocumentDiagnosticRequest.method,
];

interface Initializable {
  initialize(capabilities: ServerCapabilities, documentSelector: DocumentSelector | undefined): void;
}

// Registers each named feature for `selector` instead of the client's
// document selector. A feature's `initialize` takes the selector it registers
// for; the client passes its own to every feature.
function scopeFeatures(client: LanguageClient, methods: string[], selector: DocumentSelector): void {
  const getFeature = client.getFeature.bind(client) as unknown as (method: string) => Initializable | undefined;
  for (const method of methods) {
    const feature = getFeature(method);
    if (!feature) {
      continue;
    }
    const initialize = feature.initialize.bind(feature);
    feature.initialize = (capabilities) => initialize(capabilities, selector);
  }
}

// A `heph.run` lens gets the extension's title and tooltip from its row; any
// other lens is left alone.
function decorateLenses(lenses: vscode.CodeLens[]): vscode.CodeLens[] {
  for (const lens of lenses) {
    if (lens.command?.command !== RUN_COMMAND) {
      continue;
    }
    const row = parseRow(lens.command.arguments?.[0]);
    if (row) {
      lens.command.title = lensTitle(row);
      lens.command.tooltip = rowTooltip(row);
    }
  }
  return lenses;
}

// One more lens on each line with `heph.run` lenses: inspect what they run.
export function inspectLenses(lenses: vscode.CodeLens[], uri: vscode.Uri): vscode.CodeLens[] {
  const lines = new Map<number, { range: vscode.Range; rows: Row[] }>();
  for (const { command, range } of lenses) {
    const row = command?.command === RUN_COMMAND ? parseRow(command.arguments?.[0]) : undefined;
    if (row) {
      const rows = lines.get(range.start.line)?.rows ?? [];
      lines.set(range.start.line, { range, rows: [...rows, row] });
    }
  }
  return [...lines.values()].map(({ range, rows }) => inspectLens(range, rowTargets(rows), uri));
}

export class HephLanguageClient {
  private client: LanguageClient | undefined;
  // Serializes start/stop/restart so a second restart can't race a start that
  // is still tearing down a failed client.
  private pending: Promise<void> = Promise.resolve();
  private readonly started = new vscode.EventEmitter<LanguageClient>();
  // Fires once a client is running: after the first start and every restart.
  // Whatever the server holds per connection (open documents, focus, request
  // handlers) is set up again from here.
  readonly onDidStart = this.started.event;
  private readonly stopped = new vscode.EventEmitter<void>();
  readonly onDidStop = this.stopped.event;
  private readonly lensesRefreshed = new vscode.EventEmitter<void>();
  // The server's `workspace/codeLens/refresh`: what it attaches to files may
  // have changed.
  readonly onDidRefreshLenses = this.lensesRefreshed.event;

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly activity: HephActivity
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

  private buildClient(): LanguageClient {
    // No `transport` set: the Executable form defaults to communicating over
    // the child's stdio streams without appending a `--stdio` arg to the
    // command. heph speaks LSP over stdio directly.
    const serverOptions: ServerOptions = {
      command: bin(),
      args: LSP_ARGS,
      options: {
        cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      },
    };

    const clientOptions: LanguageClientOptions = {
      // Every file is synced, so the server scans the buffer, unsaved edits
      // included, and serves its lenses. Every other feature stays on BUILD
      // files (`scopeFeatures`): widened, heph would be a formatter, symbol
      // and completion provider for every language.
      documentSelector: [{ scheme: "file" }],
      // The client handles `heph.run`; without this the server serves no
      // lenses.
      initializationOptions: { runCommand: true },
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
        // The run buttons: one lens per row the server resolves for the
        // buffer, whose command is `heph.run` (runui.ts). Automatic, so
        // tracked and paused like symbols; the title gets the extension's
        // own run or debug affordance.
        provideCodeLenses: (document, token, next) => {
          if (this.activity.paused || !vscode.workspace.getConfiguration().get<boolean>(LENS_SETTING, true)) {
            return [];
          }
          return this.activity.track(
            `targets attached to ${vscode.workspace.asRelativePath(document.uri)}`,
            { auto: true, token },
            async (t) => {
              const lenses = decorateLenses((await next(document, t)) ?? []);
              return [...lenses, ...inspectLenses(lenses, document.uri)];
            }
          );
        },
        resolveCodeLens: async (lens, token, next) => {
          const resolved = (await next(lens, token)) ?? lens;
          decorateLenses([resolved]);
          return resolved;
        },
        // Which language features get used: the first of each in a window,
        // when it had an answer.
        provideCompletionItem: async (document, position, context, token, next) => {
          const result = await next(document, position, context, token);
          if (result && (Array.isArray(result) ? result : result.items).length) {
            trackFeatureOnce("completion");
          }
          return result;
        },
        provideHover: async (document, position, token, next) => {
          const result = await next(document, position, token);
          if (result) {
            trackFeatureOnce("hover");
          }
          return result;
        },
        provideDefinition: async (document, position, token, next) => {
          const result = await next(document, position, token);
          if (result && (!Array.isArray(result) || result.length)) {
            trackFeatureOnce("definition");
          }
          return result;
        },
        provideDocumentFormattingEdits: (document, options, token, next) => {
          trackFeatureOnce("format");
          return next(document, options, token);
        },
      },
      // What can change a listing: the server refreshes its lenses on these.
      synchronize: {
        fileEvents: [
          vscode.workspace.createFileSystemWatcher("**/BUILD*"),
          vscode.workspace.createFileSystemWatcher("**/*.star"),
          vscode.workspace.createFileSystemWatcher("**/{.hephconfig*,*.hephconfig,*.hephconfig2}"),
        ],
      },
    };

    const client = new LanguageClient(
      "hephLsp",
      "heph Language Server",
      serverOptions,
      clientOptions
    );
    scopeFeatures(client, BUILD_ONLY, BUILD_SELECTOR);
    return client;
  }

  // Makes VS Code ask for the server's lenses again (pause toggled, setting
  // changed, the server's refresh).
  refreshLenses(): void {
    const client = this.client;
    if (!client) {
      return;
    }
    const feature = client.getFeature(CodeLensRequest.method);
    const shapes = new Set<CodeLensProviderShape>();
    for (const doc of vscode.workspace.textDocuments) {
      const shape = feature.getProvider(doc);
      if (shape) {
        shapes.add(shape);
      }
    }
    for (const shape of shapes) {
      shape.onDidChangeCodeLensEmitter.fire();
    }
  }

  // The client to send requests through, running or still starting (a
  // request then waits for the start). There is none after a failed start,
  // until `heph.v1.lsp.restart`.
  requestClient(): LanguageClient {
    if (!this.client) {
      throw new Error(
        'heph language server is not running; run "heph: restart language server"'
      );
    }
    return this.client;
  }

  // The client while it runs; `undefined` while starting, stopped or after a
  // failed start or a crash.
  runningClient(): LanguageClient | undefined {
    return this.client?.isRunning() ? this.client : undefined;
  }

  // Once any start, stop or restart in progress is over, however it went:
  // only then does a missing client mean that there is no server.
  settled(): Promise<void> {
    return this.pending;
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
      throw new LspStartError(err);
    }
    // Replaces the codeLens feature's own handler, which only re-asks for
    // lenses: the store's rows went stale too.
    client.onRequest(CodeLensRefreshRequest.type, () => {
      this.lensesRefreshed.fire();
      this.refreshLenses();
      return null;
    });
    this.started.fire(client);
  }

  private async doStop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) {
      return;
    }
    this.stopped.fire();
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
  constructor(readonly cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `heph language server failed to start (\`${bin()} ${LSP_ARGS.join(
        " "
      )}\`): ${detail}`
    );
    this.name = "LspStartError";
  }
}

import * as vscode from "vscode";
import { spawn } from "child_process";
import path = require("path");
import { ErrorCodes, LanguageClient, ResponseError } from "vscode-languageclient/node";
import { FileTargets, parseFileTargets } from "./rows";
import { HephActivity } from "./activity";
import { bin } from "./bin";
import { HephLanguageClient } from "./lsp";

// The rows of each open file, for the editor title's run/debug buttons, the
// Test Explorer and the cursor command (the lenses come from the language
// server itself): one request per document version, shared by all of them.
//
// The rows come from the language server's `heph/fileTargets {uri}`, which
// scans the buffer (the client syncs every file to the server). A heph whose
// server does not serve it, or a server that is not running, is answered by
// `heph inspect file <path> --json`, which returns the same JSON from the file
// on disk.

const FILE_TARGETS = "heph/fileTargets";

// Files whose save drops every file's rows: what makes the server refresh
// its lenses, applied here for the CLI fallback, which has no server to tell
// it.
const GLOBAL_FILES = /(^|[\\/])(BUILD(\.[^\\/]*)?|[^\\/]*\.star|\.hephconfig[^\\/]*|[^\\/]*\.hephconfig2?|go\.mod|go\.sum|go\.work)$/;

interface Entry {
  version: number;
  promise: Promise<FileTargets | undefined>;
  result?: FileTargets;
  // The request failed; an explicit one asks again.
  failed?: boolean;
  // Answered by `heph inspect file`, from the file on disk: still the answer
  // for a later version of the buffer, until a save drops it.
  fromDisk?: boolean;
  cts: vscode.CancellationTokenSource;
}

export interface Resolved {
  uri: vscode.Uri;
  // `undefined` when the request failed.
  targets: FileTargets | undefined;
}

export function inWorkspace(uri: vscode.Uri): boolean {
  return uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(uri) !== undefined;
}

export class FileTargetsStore implements vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  // The last answer per file, kept across versions and invalidations, so
  // the title buttons and the Test Explorer don't flicker while re-asking.
  private readonly last = new Map<string, FileTargets>();
  private readonly resolved = new vscode.EventEmitter<Resolved>();
  readonly onDidResolve = this.resolved.event;
  private readonly invalidated = new vscode.EventEmitter<void>();
  // Cached rows were dropped: ask again.
  readonly onDidInvalidate = this.invalidated.event;
  private readonly cleared = new vscode.EventEmitter<void>();
  // Even the last answers were dropped: what was built from them is void.
  readonly onDidClear = this.cleared.event;
  // This server answered `heph/fileTargets` with MethodNotFound: use the CLI
  // until it restarts.
  private serverLacksMethod = false;
  // Errors already logged, so a broken heph does not log one per keystroke.
  private readonly logged = new Set<string>();
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly lsp: HephLanguageClient,
    private readonly activity: HephActivity,
    private readonly output: vscode.OutputChannel
  ) {
    this.disposables = [
      this.resolved,
      this.invalidated,
      this.cleared,
      lsp.onDidStart(() => {
        this.serverLacksMethod = false;
        this.invalidate();
      }),
      // The server's `workspace/codeLens/refresh`: its cached listings went
      // stale (a BUILD, `.star` or config change, a file created or deleted).
      lsp.onDidRefreshLenses(() => this.invalidate()),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        // The server sees saves itself and sends a refresh.
        if (this.lsp.runningClient() && !this.serverLacksMethod) {
          return;
        }
        if (GLOBAL_FILES.test(doc.uri.fsPath)) {
          this.invalidate();
        } else {
          this.drop(doc.uri);
          this.invalidated.fire();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.drop(doc.uri)),
    ];
  }

  eligible(uri: vscode.Uri): boolean {
    return inWorkspace(uri);
  }

  // The last rows known for the file, of any version.
  peek(uri: vscode.Uri): FileTargets | undefined {
    return this.last.get(uri.toString());
  }

  // The rows for the document's current version. An automatic request
  // (decoration, nobody clicked) is not sent while automatic requests are
  // paused, and is cancelled when they are.
  async get(
    doc: vscode.TextDocument,
    opts: { auto: boolean; token?: vscode.CancellationToken }
  ): Promise<FileTargets | undefined> {
    if (!this.eligible(doc.uri)) {
      return undefined;
    }
    const key = doc.uri.toString();
    let e = this.entries.get(key);
    if (!e || (e.version !== doc.version && !e.fromDisk) || (e.failed && !opts.auto)) {
      if (opts.auto && this.activity.paused) {
        return undefined;
      }
      e?.cts.cancel();
      e = this.request(doc, opts.auto);
      this.entries.set(key, e);
    }
    if (!opts.token) {
      return e.promise;
    }
    // A caller that gives up does not cancel the shared request: another
    // consumer may be waiting on it.
    const token = opts.token;
    return Promise.race([
      e.promise,
      new Promise<undefined>((resolve) => {
        if (token.isCancellationRequested) {
          resolve(undefined);
        }
        token.onCancellationRequested(() => resolve(undefined));
      }),
    ]);
  }

  private request(doc: vscode.TextDocument, auto: boolean): Entry {
    const cts = new vscode.CancellationTokenSource();
    const rel = vscode.workspace.asRelativePath(doc.uri);
    const entry: Entry = {
      version: doc.version,
      cts,
      promise: Promise.resolve(undefined),
    };
    entry.promise = this.activity
      .track(`targets attached to ${rel}`, { auto, token: cts.token }, (t) => this.fetch(doc, t, entry))
      .then(
        (targets) => {
          if (cts.token.isCancellationRequested) {
            return undefined;
          }
          entry.result = targets;
          this.last.set(doc.uri.toString(), targets);
          this.resolved.fire({ uri: doc.uri, targets });
          return targets;
        },
        (err) => {
          if (cts.token.isCancellationRequested) {
            return undefined;
          }
          // Cached as a failure for this version: no retry per keystroke.
          // An explicit command re-asks after an edit or a refresh.
          this.logOnce(`heph: listing the targets attached to ${rel} failed: ${err instanceof Error ? err.message : err}`);
          if (!auto) {
            this.entries.delete(doc.uri.toString());
            throw err;
          }
          entry.failed = true;
          this.resolved.fire({ uri: doc.uri, targets: undefined });
          return undefined;
        }
      );
    return entry;
  }

  private logOnce(message: string): void {
    if (this.logged.has(message)) {
      return;
    }
    this.logged.add(message);
    this.output.appendLine(message);
  }

  private async fetch(doc: vscode.TextDocument, token: vscode.CancellationToken, entry: Entry): Promise<FileTargets> {
    // A starting server is waited for rather than answered by the CLI and
    // asked again once it runs.
    await this.lsp.settled();
    if (token.isCancellationRequested) {
      throw new vscode.CancellationError();
    }
    let client: LanguageClient | undefined;
    try {
      client = this.serverLacksMethod ? undefined : this.lsp.requestClient();
    } catch {
      client = undefined;
    }
    if (client) {
      try {
        // The client sends the buffer's pending change before any request,
        // so the server answers for the text on screen.
        const result = await client.sendRequest<unknown>(
          FILE_TARGETS,
          { uri: client.code2ProtocolConverter.asUri(doc.uri) },
          token
        );
        const parsed = parseFileTargets(result);
        if (!parsed) {
          throw new Error(`${FILE_TARGETS}: unexpected response: ${JSON.stringify(result)}`);
        }
        return parsed;
      } catch (err) {
        if (err instanceof ResponseError && err.code === ErrorCodes.MethodNotFound) {
          this.serverLacksMethod = true;
          this.logOnce(`heph: the language server does not serve ${FILE_TARGETS}; using \`heph inspect file\``);
        } else if (token.isCancellationRequested || this.lsp.runningClient()) {
          // InvalidParams (a URI the server refuses) and RequestFailed (an
          // engine failure) included: the CLI would say the same.
          throw err;
        }
        // Otherwise the server failed to start or died: the CLI answers.
      }
    }
    entry.fromDisk = true;
    return inspectFile(doc.uri, token);
  }

  private drop(uri: vscode.Uri): void {
    const key = uri.toString();
    this.entries.get(key)?.cts.cancel();
    this.entries.delete(key);
  }

  // Drops every cached answer; consumers ask again.
  invalidate(): void {
    for (const e of this.entries.values()) {
      e.cts.cancel();
    }
    this.entries.clear();
    this.logged.clear();
    this.invalidated.fire();
  }

  // Another heph answers now: forgets everything, the last rows too, whose
  // argv may name the old one.
  clear(): void {
    this.last.clear();
    this.serverLacksMethod = false;
    this.cleared.fire();
    this.invalidate();
  }

  dispose(): void {
    for (const e of this.entries.values()) {
      e.cts.cancel();
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

// `heph inspect file <path> --json`, run from the file's workspace folder with
// the path relative to it. Exit 1 with no JSON is a path heph refuses
// (outside the root, a directory, missing): no rows.
export function inspectFile(uri: vscode.Uri, token: vscode.CancellationToken): Promise<FileTargets> {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  const cwd = folder?.uri.fsPath ?? path.dirname(uri.fsPath);
  return new Promise<FileTargets>((resolve, reject) => {
    const proc = spawn(bin(), ["inspect", "file", path.relative(cwd, uri.fsPath), "--json"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    proc.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const sub = token.onCancellationRequested(() => proc.kill());
    proc.on("error", (err) => {
      sub.dispose();
      reject(err);
    });
    proc.on("close", (code) => {
      sub.dispose();
      if (token.isCancellationRequested) {
        reject(new vscode.CancellationError());
        return;
      }
      if (code === 1 && !stdout.trim()) {
        resolve({ rows: [], skipped: [] });
        return;
      }
      if (code !== 0) {
        reject(new Error(`\`heph inspect file\` exited ${code}: ${stderr.trim() || "no output"}`));
        return;
      }
      let parsed: FileTargets | undefined;
      try {
        parsed = parseFileTargets(JSON.parse(stdout));
      } catch {
        parsed = undefined;
      }
      if (!parsed) {
        reject(new Error(`\`heph inspect file\`: unexpected output: ${stdout.slice(0, 200)}`));
        return;
      }
      resolve(parsed);
    });
  });
}

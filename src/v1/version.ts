import * as vscode from "vscode";
import { execFile } from "child_process";
import path = require("path");
import { bin } from "./bin";

// Which heph answers in this workspace, and when that changes.
//
// A workspace pins its heph in `.hephconfig` (or a profile), and every command
// re-executes into the pinned release. What this extension holds from one
// heph (a running language server, rows, schemas) is not another's answer, so
// a change drops all of it (`extension.ts` wires that).
//
// The version is asked of heph rather than read from the file: `heph version`
// resolves the pin like any command, profiles and parent directories
// included, and downloads a release that is not there yet, so what restarts
// next finds it installed.

// The first command after a new pin downloads it.
const TIMEOUT_MS = 5 * 60_000;

const CONFIG_GLOB = "**/{.hephconfig,.hephconfig2,*.hephconfig,*.hephconfig2}";

// The base config, its legacy name, and the profiles laid over them
// (`ci.hephconfig`), in any directory.
export function isConfigFile(fsPath: string): boolean {
  const name = path.basename(fsPath);
  return name.endsWith(".hephconfig") || name.endsWith(".hephconfig2");
}

// Fires with a heph config that was saved here or changed on disk. Both: the
// file watcher alone sees changes from outside (a branch switch), but has been
// seen to never report a save. One save may fire twice.
export class ConfigFiles implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly disposables: vscode.Disposable[];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher(CONFIG_GLOB);
    const fire = (uri: vscode.Uri) => this.changed.fire(uri);
    this.disposables = [
      this.changed,
      watcher,
      watcher.onDidChange(fire),
      watcher.onDidCreate(fire),
      watcher.onDidDelete(fire),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === "file" && isConfigFile(doc.uri.fsPath)) {
          fire(doc.uri);
        }
      }),
    ];
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export interface Heph {
  bin: string;
  version: string;
}

// Remembers the last answer; says when a new one differs.
export class VersionTracker {
  private known: Heph | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private asked = false;

  constructor(
    // Rejects when heph cannot tell.
    private readonly ask: () => Promise<Heph>,
    private readonly onChange: (now: Heph, before: Heph | undefined) => void,
    private readonly onError: (err: unknown) => void
  ) {}

  // The first answer is what everything started with, not a change; an answer
  // after a first failure is one, since nothing could start before it. A
  // later failure changes nothing: what runs keeps running.
  //
  // One at a time; a call during a check makes it check once more.
  check(): Promise<void> {
    this.again = true;
    this.running ??= this.run().finally(() => (this.running = undefined));
    return this.running;
  }

  private async run(): Promise<void> {
    while (this.again) {
      this.again = false;
      const first = !this.asked;
      this.asked = true;
      try {
        const now = await this.ask();
        const before = this.known;
        this.known = now;
        if (!first && (now.bin !== before?.bin || now.version !== before.version)) {
          this.onChange(now, before);
        }
      } catch (err) {
        this.onError(err);
      }
    }
  }
}

// `heph version`, from the directory the language server runs in.
export function askVersion(): Promise<Heph> {
  const command = bin();
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ["version"],
      { cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, timeout: TIMEOUT_MS },
      (err, stdout, stderr) => {
        const version = stdout.trim();
        if (err || !version) {
          reject(new Error(`\`${command} version\` failed: ${stderr.trim() || err?.message || "no output"}`));
          return;
        }
        resolve({ bin: command, version });
      }
    );
  });
}

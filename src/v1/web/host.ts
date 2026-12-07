import * as vscode from "vscode";
import type { BaseLanguageClient, LanguageClientOptions } from "vscode-languageclient/browser";
import { ExecResult, HephHost } from "../host";
import { VmLanguageClient } from "./client";
import { HephVm, Mounted, mountPoints, Report } from "./vm";

// The web host: heph in a Linux VM in the extension host (vm.ts). The VM
// boots at the first need (the language server's start, a .hephconfig
// schema) and mounts the workspace folders open then.
//
// The server sees the folders at their place in the guest, as file URIs
// (file:///workspace/<name>/...): the client's URI converters map them to
// and from the editor's own (vscode-vfs://github/..., vscode-test-web://...).
export class WebHost implements HephHost, vscode.Disposable {
  readonly onDidChangeBinary = new vscode.EventEmitter<void>().event;

  // Fixed at activation: a folder added later is not in the VM.
  private readonly mounts: Mounted[];
  private vm: Promise<HephVm> | undefined;
  private readonly folders = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    this.output.appendLine(
      "heph: the workspace folders changed; reload the window for heph to see the new set"
    );
  });

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly output: vscode.OutputChannel
  ) {
    this.mounts = mountPoints(vscode.workspace.workspaceFolders ?? []);
  }

  describe(): string {
    return "heph (in the browser VM)";
  }

  supports(uri: vscode.Uri): boolean {
    return this.mountFor(uri) !== undefined;
  }

  async exec(args: string[], cwd: vscode.Uri, timeoutMs: number): Promise<ExecResult> {
    let ready: { vm: HephVm; guest: string };
    try {
      ready = await this.ready(cwd);
    } catch (err) {
      return { stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) };
    }
    try {
      const r = await ready.vm.exec(args, ready.guest, timeoutMs);
      if (r.timedOut) {
        return { stdout: r.stdout, stderr: r.stderr, error: "timed out", timedOut: true };
      }
      if (r.exitCode !== 0) {
        const how = r.exitCode === null ? "was killed by a signal" : `exited ${r.exitCode}`;
        return { stdout: r.stdout, stderr: r.stderr, error: how };
      }
      return { stdout: r.stdout, stderr: r.stderr };
    } catch (err) {
      return { stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  createLanguageClient(
    id: string,
    name: string,
    args: string[],
    options: LanguageClientOptions
  ): BaseLanguageClient {
    const spawn = async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        throw new Error("no folder is open");
      }
      const { vm, guest } = await this.ready(folder.uri);
      return vm.spawn(args, guest);
    };
    return new VmLanguageClient(
      id,
      name,
      {
        ...options,
        uriConverters: {
          code2Protocol: (uri) => this.toGuestUri(uri),
          protocol2Code: (value) => this.fromGuestUri(value),
        },
      },
      spawn,
      this.output
    );
  }

  // The VM, booted, with heph ready for the workspace `dir` is in; and
  // `dir`'s path in the guest.
  private async ready(dir: vscode.Uri): Promise<{ vm: HephVm; guest: string }> {
    const mount = this.mountFor(dir);
    if (!mount) {
      throw new Error(`${dir.toString()} is not in a workspace folder`);
    }
    return withLazyProgress(async (report) => {
      if (!this.vm) {
        const booting = HephVm.boot(this.extensionUri, this.mounts, this.output, report);
        this.vm = booting;
        booting.catch(() => {
          if (this.vm === booting) {
            this.vm = undefined;
          }
        });
      }
      const vm = await this.vm;
      await vm.prepare(await findRoot(dir, mount.folder.uri), report);
      return { vm, guest: this.guestPath(dir, mount) };
    });
  }

  private mountFor(uri: vscode.Uri): Mounted | undefined {
    return this.mounts.find((m) => {
      const root = m.folder.uri;
      return (
        uri.scheme === root.scheme &&
        uri.authority === root.authority &&
        (uri.path === root.path || uri.path.startsWith(withSlash(root.path)))
      );
    });
  }

  private guestPath(uri: vscode.Uri, mount: Mounted): string {
    return mount.guest + uri.path.slice(mount.folder.uri.path.replace(/\/$/, "").length);
  }

  private toGuestUri(uri: vscode.Uri): string {
    const mount = this.mountFor(uri);
    return mount ? vscode.Uri.file(this.guestPath(uri, mount)).toString() : uri.toString();
  }

  private fromGuestUri(value: string): vscode.Uri {
    const uri = vscode.Uri.parse(value);
    if (uri.scheme !== "file") {
      return uri;
    }
    for (const m of this.mounts) {
      if (uri.path === m.guest || uri.path.startsWith(`${m.guest}/`)) {
        const root = m.folder.uri;
        return root.with({ path: root.path.replace(/\/$/, "") + uri.path.slice(m.guest.length) });
      }
    }
    return uri;
  }

  dispose(): void {
    this.folders.dispose();
    void this.vm?.then((vm) => vm.stop(), () => undefined);
  }
}

function withSlash(path: string): string {
  return path.endsWith("/") ? path : `${path}/`;
}

// The heph workspace `dir` is in: the nearest directory up from it, within
// its workspace folder, that has a config; else the folder itself.
async function findRoot(dir: vscode.Uri, folder: vscode.Uri): Promise<vscode.Uri> {
  for (let d = dir; ; d = vscode.Uri.joinPath(d, "..")) {
    for (const name of [".hephconfig", ".hephconfig2"]) {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.joinPath(d, name));
        return d;
      } catch {
        // Not here.
      }
    }
    if (d.path.replace(/\/$/, "") === folder.path.replace(/\/$/, "") || d.path === "/") {
      return folder;
    }
  }
}

// Runs `fn`, showing a notification only once it reports something (a
// download, the boot): the many calls that find everything ready show none.
async function withLazyProgress<T>(fn: (report: Report) => Promise<T>): Promise<T> {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let progress: vscode.Progress<{ message?: string }> | undefined;
  let started = false;
  let last = "";
  const report: Report = (message) => {
    last = message;
    if (progress) {
      progress.report({ message });
    } else if (!started) {
      started = true;
      void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "heph" },
        (p) => {
          progress = p;
          p.report({ message: last });
          return finished;
        }
      );
    }
  };
  try {
    return await fn(report);
  } finally {
    finish();
  }
}

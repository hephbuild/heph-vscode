import * as vscode from "vscode";
import { execFile } from "child_process";
import {
  BaseLanguageClient,
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from "vscode-languageclient/node";
import { bin } from "./bin";
import { ExecResult, HephHost } from "./host";

// The desktop host: the `heph.bin1` binary, spawned on this machine.
export class NodeHost implements HephHost, vscode.Disposable {
  private readonly binaryChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeBinary = this.binaryChanged.event;
  private readonly watch = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("heph.bin1")) {
      this.binaryChanged.fire();
    }
  });

  describe(): string {
    return bin();
  }

  supports(uri: vscode.Uri): boolean {
    return uri.scheme === "file";
  }

  exec(args: string[], cwd: vscode.Uri, timeoutMs: number): Promise<ExecResult> {
    return new Promise((resolve) => {
      execFile(
        bin(),
        args,
        { cwd: cwd.fsPath, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ stdout, stderr });
            return;
          }
          resolve({ stdout, stderr, error: err.message, timedOut: err.killed });
        }
      );
    });
  }

  createLanguageClient(
    id: string,
    name: string,
    args: string[],
    options: LanguageClientOptions
  ): BaseLanguageClient {
    // No `transport` set: the Executable form defaults to communicating over
    // the child's stdio streams without appending a `--stdio` arg to the
    // command. heph speaks LSP over stdio directly.
    const serverOptions: ServerOptions = {
      command: bin(),
      args,
      options: {
        cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      },
    };
    return new LanguageClient(id, name, serverOptions, options);
  }

  dispose(): void {
    this.watch.dispose();
    this.binaryChanged.dispose();
  }
}

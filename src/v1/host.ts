import * as vscode from "vscode";
import type { BaseLanguageClient, LanguageClientOptions } from "vscode-languageclient";

// Where v1 runs heph. On the desktop it is the `heph.bin1` binary on this
// machine (`node.ts`); in VS Code for the Web, where an extension cannot
// spawn processes, it is heph's linux/arm64 build in a Linux VM compiled to
// WebAssembly (`web/`). Everything else in v1 goes through this interface
// and works the same on both.
export interface HephHost {
  // What runs, for messages: the command line on the desktop.
  describe(): string;

  // Whether heph can run for this file: a local file on the desktop, a file
  // in a workspace folder (the VM's mounts) on the web.
  supports(uri: vscode.Uri): boolean;

  // Runs heph with `args` in the directory `cwd`. Never rejects: a program
  // that could not start, failed or ran out of time is in the result.
  exec(args: string[], cwd: vscode.Uri, timeoutMs: number): Promise<ExecResult>;

  // A language client for `heph tool build-lsp`, not yet started.
  createLanguageClient(
    id: string,
    name: string,
    args: string[],
    options: LanguageClientOptions
  ): BaseLanguageClient;

  // Fires when another heph would run from now on (`heph.bin1` changed).
  readonly onDidChangeBinary: vscode.Event<void>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  // Why the program did not exit 0 (did not start, exit status, signal,
  // timeout); undefined on success.
  error?: string;
  timedOut?: boolean;
}

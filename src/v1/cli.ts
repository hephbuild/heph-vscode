import * as vscode from "vscode";
import { spawn } from "child_process";
import path = require("path");
import { bin } from "./bin";

export interface CliResult {
  // null when a signal ended it.
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_OUTPUT = 32 * 1024 * 1024;

// Runs heph and collects its output, whatever the exit code. Rejects when it
// does not start, takes longer than `timeoutMs` (if given), prints more than
// `MAX_OUTPUT`, or is cancelled (a `CancellationError`).
export function runHeph(
  args: string[],
  cwd: string,
  token: vscode.CancellationToken,
  timeoutMs?: number
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    if (token.isCancellationRequested) {
      reject(new vscode.CancellationError());
      return;
    }
    const proc = spawn(bin(), args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out: string[] = [];
    const err: string[] = [];
    let size = 0;
    const stop = (error: Error) => {
      done();
      proc.kill();
      reject(error);
    };
    const collect = (into: string[]) => (d: string) => {
      into.push(d);
      size += d.length;
      if (size > MAX_OUTPUT) {
        stop(new Error(`\`heph ${args.join(" ")}\` printed more than ${MAX_OUTPUT / 1024 / 1024} MB`));
      }
    };
    proc.stdout.setEncoding("utf8").on("data", collect(out));
    proc.stderr.setEncoding("utf8").on("data", collect(err));
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => stop(new Error(`\`heph ${args.join(" ")}\` did not finish within ${timeoutMs / 1000} s`)),
            timeoutMs
          );
    const sub = token.onCancellationRequested(() => stop(new vscode.CancellationError()));
    const done = () => {
      clearTimeout(timer);
      sub.dispose();
    };
    proc.on("error", (e) => {
      done();
      reject(e);
    });
    proc.on("close", (code) => {
      done();
      resolve({ code, stdout: out.join(""), stderr: err.join("") });
    });
  });
}

// The directory heph runs in for a resource: its workspace folder.
export function folderOf(uri: vscode.Uri | undefined): string | undefined {
  const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
  if (folder) {
    return folder.uri.fsPath;
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? (uri?.scheme === "file" ? path.dirname(uri.fsPath) : undefined);
}

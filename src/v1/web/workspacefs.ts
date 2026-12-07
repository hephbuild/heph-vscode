import * as vscode from "vscode";
import type { Fs, FsAttr, FsDirEntry, FsFile, FsFileType, FsOpenFlags } from "unkernel";
import { FsError } from "unkernel";

// A workspace folder as a file system the VM mounts (over 9p): read-only,
// every call answered through vscode.workspace.fs, so it works for whatever
// backs the folder (a GitHub repository on github.dev, a local folder opened
// in vscode.dev, the test file system of @vscode/test-web).
export class WorkspaceFs implements Fs {
  constructor(private readonly root: vscode.Uri) {}

  private uri(path: string): vscode.Uri {
    return path === "/" ? this.root : vscode.Uri.joinPath(this.root, path);
  }

  async getattr(path: string): Promise<FsAttr> {
    const stat = await call(() => vscode.workspace.fs.stat(this.uri(path)));
    const type = fileType(stat.type);
    return {
      type,
      mode: type === "dir" ? 0o755 : 0o644,
      size: type === "dir" ? 0 : stat.size,
      mtimeMs: stat.mtime,
      ctimeMs: stat.ctime,
    };
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    const entries = await call(() => vscode.workspace.fs.readDirectory(this.uri(path)));
    return entries.map(([name, type]) => ({ name, type: fileType(type) }));
  }

  // The whole file is read at open: workspace.fs has no ranged reads.
  async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
    if (flags.write || flags.truncate || flags.append) {
      throw new FsError("EROFS");
    }
    const uri = this.uri(path);
    const [bytes, attr] = await Promise.all([
      call(() => vscode.workspace.fs.readFile(uri)),
      this.getattr(path),
    ]);
    return {
      read: (offset, length) => bytes.subarray(offset, offset + length),
      getattr: () => ({ ...attr, size: bytes.length }),
    };
  }
}

// stat() follows symbolic links; a link to a directory has both bits.
function fileType(type: vscode.FileType): FsFileType {
  return type & vscode.FileType.Directory ? "dir" : "file";
}

// workspace.fs errors as the errno the guest sees.
async function call<T>(fn: () => Thenable<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof vscode.FileSystemError) {
      switch (err.code) {
        case "FileNotFound":
          throw new FsError("ENOENT", err.message);
        case "FileNotADirectory":
          throw new FsError("ENOTDIR", err.message);
        case "FileIsADirectory":
          throw new FsError("EISDIR", err.message);
        case "NoPermissions":
          throw new FsError("EACCES", err.message);
        case "FileExists":
          throw new FsError("EEXIST", err.message);
      }
    }
    throw err;
  }
}

import * as vscode from "vscode";
import { execFile } from "child_process";
import fs = require("fs");
import net = require("net");

// Ports on 127.0.0.1, for debug clicks: picking free ones, and learning when a
// debug server is up. heph never probes (the endpoints spec, EP4); readiness
// is the client's, so these do.

// `n` distinct free ports. Every listener stays open until all are picked, so
// the OS cannot hand the same port out twice.
export async function freePorts(n: number): Promise<number[]> {
  const servers: net.Server[] = [];
  try {
    const ports: number[] = [];
    for (let i = 0; i < n; i++) {
      const srv = net.createServer();
      srv.unref();
      servers.push(srv);
      ports.push(
        await new Promise<number>((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            return port ? resolve(port) : reject(new Error("no free port"));
          });
        })
      );
    }
    return ports;
  } finally {
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  }
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// Whether `/proc/net/tcp`'s or `tcp6`'s table has a socket listening (state
// 0A) on `port`, on any local address.
export function procNetListens(table: string, port: number): boolean {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  return table
    .split("\n")
    .slice(1)
    .some((line) => {
      const cols = line.trim().split(/\s+/);
      return cols.length > 3 && cols[1].endsWith(`:${hex}`) && cols[3] === "0A";
    });
}

// Whether something listens on 127.0.0.1:port, read without connecting to it.
// `undefined` where the extension has no way to tell.
export async function isListening(port: number): Promise<boolean | undefined> {
  if (process.platform === "linux") {
    const read = (f: string) => fs.promises.readFile(f, "utf8").catch(() => "");
    const [v4, v6] = await Promise.all([read("/proc/net/tcp"), read("/proc/net/tcp6")]);
    return procNetListens(v4, port) || procNetListens(v6, port);
  }
  if (process.platform === "darwin") {
    return new Promise((resolve) => {
      // Exits 1 with no output when nothing matches.
      execFile("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 5000 }, (err, stdout) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        resolve(code === "ENOENT" ? undefined : stdout.trim().length > 0);
      });
    });
  }
  return undefined;
}

// Whether `isListening` can answer on this platform.
export function canTellListening(): boolean {
  return process.platform === "linux" || process.platform === "darwin";
}

// Until the server on `port` is up (true), or the run ends or the user
// cancels (false). `connect` probes with a connection that closes at once;
// `listen` reads the port's state without connecting. No overall timeout:
// heph may be building first.
export async function waitUntilReady(
  port: number,
  how: "connect" | "listen",
  ended: Promise<unknown>,
  token: vscode.CancellationToken
): Promise<boolean> {
  let over = false;
  void ended.then(() => (over = true));
  while (!over && !token.isCancellationRequested) {
    const up = how === "connect" ? await canConnect(port) : await isListening(port);
    if (up === undefined) {
      return false;
    }
    if (up) {
      return !over;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

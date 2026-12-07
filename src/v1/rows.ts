// The rows heph serves for a file (`heph/fileTargets`, `heph inspect file
// --json`, and each `heph.run` lens's argument): which targets attach to it,
// where, and the exact argv a click runs. Pure data and helpers; nothing here
// talks to VS Code's UI or runs anything.
//
// Contract (attached targets spec, "Listing, query and JSON" and "What the LSP
// serves"): lines are 1-based, an optional field is always present (as
// `null` when unset), and the row is add-only. So unknown fields are ignored,
// an unknown `at.kind` places the row by its `line` alone, an unknown skip
// reason is a skip with no detail, and a row that does not have the shape a
// click needs is dropped.
import path = require("path");

export interface At {
  // "file", "line" or "symbol"; additive-only.
  kind: string;
  // 1-based; `null` for a file row.
  line: number | null;
  // 1-based, inclusive; a symbol row's range ends here.
  end_line: number | null;
  symbol: string | null;
}

// A port the target serves (the endpoints spec: `endpoints = {name:
// heph.core.endpoint(protocol, port)}` on an entrypoint). The extension acts
// on `protocol`, a label it looks up in its own table (`attachPlan`), never
// on `name`, which is only the key of `--endpoint <name>=P`.
export interface Endpoint {
  name: string;
  // Open string: "delve", "v8-inspector", "chrome-devtools",
  // "bun-inspector", "gdb-remote", "debugpy", … heph never reads it.
  protocol: string;
  // The default port, used when a run is given none.
  port: number;
  // The target dials the client instead of listening.
  dial: boolean;
}

export interface TargetRef {
  package: string;
  name: string;
  args: Record<string, string>;
}

export interface Row {
  addr: string;
  target: TargetRef | null;
  // The target's doc title (its name when it has no doc).
  title: string;
  doc: string;
  at: At;
  // Ready to exec as is: argv[0] is the heph that answered.
  argv: string[];
  // The heph root; the run starts there.
  cwd: string;
  entrypoint: boolean;
  cached: boolean;
  // Sorted by name; empty when the target serves none.
  endpoints: Endpoint[];
}

export interface Skipped {
  reason: string;
  [field: string]: unknown;
}

export interface FileTargets {
  rows: Row[];
  skipped: Skipped[];
}

export const EMPTY: FileTargets = { rows: [], skipped: [] };

// An endpoint name's rule (`EndpointName`). One that breaks it would put
// something other than a name on the command line.
const ENDPOINT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
// A protocol label's rule.
const PROTOCOL = /^[a-z0-9-]{1,32}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// A 1-based line, `null` when unset, `undefined` when malformed.
function line(v: unknown): number | null | undefined {
  if (v === null || v === undefined) {
    return null;
  }
  return Number.isInteger(v) && (v as number) >= 1 ? (v as number) : undefined;
}

function parseAt(v: unknown): At | undefined {
  if (!isObject(v) || typeof v.kind !== "string") {
    return undefined;
  }
  const start = line(v.line);
  const end = line(v.end_line);
  if (start === undefined || end === undefined) {
    return undefined;
  }
  // A row placed on a line must say which.
  if ((v.kind === "line" || v.kind === "symbol") && start === null) {
    return undefined;
  }
  return {
    kind: v.kind,
    line: start,
    end_line: start !== null && end !== null && end >= start ? end : null,
    symbol: typeof v.symbol === "string" ? v.symbol : null,
  };
}

function isPort(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
}

// `[]` when unset, `undefined` when malformed: a row whose endpoints cannot
// be told apart, or given ports, is not one a click can run.
function parseEndpoints(v: unknown): Endpoint[] | undefined {
  if (v === null || v === undefined) {
    return [];
  }
  if (!Array.isArray(v)) {
    return undefined;
  }
  const out: Endpoint[] = [];
  for (const e of v) {
    if (
      !isObject(e) ||
      typeof e.name !== "string" ||
      !ENDPOINT_NAME.test(e.name) ||
      typeof e.protocol !== "string" ||
      !PROTOCOL.test(e.protocol) ||
      !isPort(e.port) ||
      (e.dial !== undefined && e.dial !== null && typeof e.dial !== "boolean")
    ) {
      return undefined;
    }
    out.push({ name: e.name, protocol: e.protocol, port: e.port, dial: e.dial === true });
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (out.some((e, i) => i > 0 && out[i - 1].name === e.name)) {
    return undefined;
  }
  return out;
}

function parseTarget(v: unknown): TargetRef | null {
  if (!isObject(v) || typeof v.package !== "string" || typeof v.name !== "string") {
    return null;
  }
  const args: Record<string, string> = {};
  if (isObject(v.args)) {
    for (const [k, val] of Object.entries(v.args)) {
      if (typeof val === "string") {
        args[k] = val;
      }
    }
  }
  return { package: v.package, name: v.name, args };
}

// A row a click can run, or `undefined`.
export function parseRow(v: unknown): Row | undefined {
  if (!isObject(v) || typeof v.addr !== "string" || !v.addr) {
    return undefined;
  }
  const argv = v.argv;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((s) => typeof s === "string" && s)) {
    return undefined;
  }
  if (typeof v.cwd !== "string" || !path.isAbsolute(v.cwd)) {
    return undefined;
  }
  // A row with `debug` comes from a heph built before endpoints replaced it
  // (`--param <port_param>=N`): run as a plain row, its debugger would start
  // and wait for an attach that never comes.
  if (v.debug !== undefined && v.debug !== null) {
    return undefined;
  }
  const at = parseAt(v.at);
  const endpoints = parseEndpoints(v.endpoints);
  if (!at || !endpoints) {
    return undefined;
  }
  return {
    addr: v.addr,
    target: parseTarget(v.target),
    title: typeof v.title === "string" && v.title ? v.title : v.addr,
    doc: typeof v.doc === "string" ? v.doc : "",
    at,
    argv: (argv as string[]).slice(),
    cwd: v.cwd,
    entrypoint: v.entrypoint === true,
    cached: v.cached === true,
    endpoints,
  };
}

// `undefined` when `v` is not `{rows, skipped}` at all; otherwise the rows a
// click can run.
export function parseFileTargets(v: unknown): FileTargets | undefined {
  if (!isObject(v) || !Array.isArray(v.rows)) {
    return undefined;
  }
  const rows: Row[] = [];
  for (const r of v.rows) {
    const parsed = parseRow(r);
    if (parsed) {
      rows.push(parsed);
    }
  }
  const skipped: Skipped[] = [];
  if (Array.isArray(v.skipped)) {
    for (const s of v.skipped) {
      if (isObject(s) && typeof s.reason === "string") {
        skipped.push(s as Skipped);
      }
    }
  }
  return { rows, skipped };
}

// The 0-based lines a row covers, or `undefined` for a file row.
export function rowLines(row: Row): { start: number; end: number } | undefined {
  if (row.at.line === null) {
    return undefined;
  }
  return { start: row.at.line - 1, end: (row.at.end_line ?? row.at.line) - 1 };
}

// The rows placed on the code at `line0` (0-based): a symbol row whose range
// holds it, a line row on it. File rows are not "at" any line.
export function rowsAtLine(rows: Row[], line0: number): Row[] {
  return rows.filter((r) => {
    const l = rowLines(r);
    return l !== undefined && l.start <= line0 && line0 <= l.end;
  });
}

// The endpoints a Debug click can attach to: a label in the extension's
// table, served by the target (a `dial` endpoint would need the client to
// listen, which no label in the table does).
export function debuggable(row: Row): Endpoint[] {
  return row.endpoints.filter((e) => !e.dial && attachPlan(e.protocol, e.port) !== undefined);
}

// A row whose click debugs: it has an endpoint the extension can attach to.
// Any other row (no endpoints, or only labels the extension does not know)
// runs its argv as is, on the endpoints' default ports.
export function isDebugRow(row: Row): boolean {
  return debuggable(row).length > 0;
}

// The argv a debug click runs: the row's, plus `--endpoint <name>=<port>` for
// every endpoint (so two runs never share a default port), `--invocation
// <id>`, and, for the prepare step, `--prepare --json`. Nothing else is added
// (the endpoints spec, EP8). heph takes trailing args only after `--`, so the
// flags go before one when the row has it.
export function endpointArgv(
  row: Row,
  ports: Record<string, number>,
  invocation: string,
  prepare: boolean,
  jsonOut?: string
): string[] {
  const flags: string[] = [];
  for (const e of row.endpoints) {
    flags.push("--endpoint", `${e.name}=${ports[e.name] ?? e.port}`);
  }
  flags.push("--invocation", invocation);
  if (prepare) {
    flags.push("--prepare", "--json");
  } else if (jsonOut) {
    flags.push("--json-out", jsonOut);
  }
  const dashes = row.argv.indexOf("--");
  if (dashes < 0) {
    return [...row.argv, ...flags];
  }
  return [...row.argv.slice(0, dashes), ...flags, ...row.argv.slice(dashes)];
}

// The part of a `heph run` record (output contract 2) a debug run reads.
export interface RunRecord {
  outcome: string;
  exit_code: number | null;
  hints: { kind: string }[];
}

// The entrypoint's own record in a `heph run --json-out` file: the last
// selected record (a dependency that failed comes before it, unselected).
// The file is a JSON list, one record per line, with no `]` when the run was
// stopped; `undefined` when it holds no selected record.
export function entrypointRecord(text: string): RunRecord | undefined {
  let records: unknown[] = [];
  try {
    const all = JSON.parse(text);
    records = Array.isArray(all) ? all : [];
  } catch {
    // A list cut short: its records are still one per line.
    for (const line of text.split("\n")) {
      const json = line.trim().replace(/^[[,]\s*/, "").replace(/\s*[,\]]$/, "");
      if (json.startsWith("{")) {
        try {
          records.push(JSON.parse(json));
        } catch {
          // A torn last line.
        }
      }
    }
  }
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i] as Partial<RunRecord> & { selected?: unknown };
    if (r && typeof r === "object" && r.selected === true && typeof r.outcome === "string") {
      return {
        outcome: r.outcome,
        exit_code: typeof r.exit_code === "number" ? r.exit_code : null,
        hints: Array.isArray(r.hints) ? r.hints.filter((h) => typeof h?.kind === "string") : [],
      };
    }
  }
  return undefined;
}

// Why a debug run exited before its server was ready, from its `--json-out`
// file (`undefined`: the file was never opened), by the endpoints spec's
// client rules:
// - `refused`: heph refused the command line before opening the file (exit
//   2; also a heph older than `--json-out`). Not retried.
// - `heph_failed`: heph failed before the run reached the entrypoint (a
//   config it cannot load, say). Not retried.
// - `invocation_in_use`: the ID is held by a live invocation. Retried with a
//   fresh one.
// - `exited`: the entrypoint ran and exited, or its port was taken. Retried
//   with new ports and a new ID.
export type EarlyExit = "refused" | "heph_failed" | "invocation_in_use" | "exited";

export function earlyExit(jsonOut: string | undefined): EarlyExit {
  if (jsonOut === undefined) {
    return "refused";
  }
  const record = entrypointRecord(jsonOut);
  if (!record) {
    return "heph_failed";
  }
  if (record.outcome === "failed" && record.hints.some((h) => h.kind === "fresh_invocation_id")) {
    return "invocation_in_use";
  }
  return "exited";
}

// `--invocation`'s rule: `[a-z0-9_-]{1,64}`, lowercase.
export const INVOCATION_ID = /^[a-z0-9_-]{1,64}$/;

// One entry of `source_map`: paths the debuggee reports under `from` are the
// workspace's under `to`. `relative` maps the workspace-relative paths a
// compiled output names (`from` is ""); `invocation` maps the invocation
// sandbox an interpreter runs in.
export interface SourceMapEntry {
  origin: string;
  from: string;
  to: string;
}

export interface PreparedEndpoint {
  name: string;
  protocol: string;
  // `127.0.0.1:P`.
  address: string;
  dial: boolean;
  source_map: SourceMapEntry[];
  // The staged path of the endpoint's `program` dep, when it names one.
  program: string | null;
}

// `heph run <argv> --invocation <id> --prepare --json`'s record
// (`PrepareEntry`): what a client needs to attach, known before the run.
export interface Prepared {
  addr: string;
  invocation: string;
  sandbox: string;
  endpoints: PreparedEndpoint[];
}

export function parsePrepared(v: unknown): Prepared | undefined {
  if (
    !isObject(v) ||
    typeof v.addr !== "string" ||
    typeof v.invocation !== "string" ||
    typeof v.sandbox !== "string" ||
    !Array.isArray(v.endpoints)
  ) {
    return undefined;
  }
  const endpoints: PreparedEndpoint[] = [];
  for (const e of v.endpoints) {
    if (!isObject(e) || typeof e.name !== "string" || typeof e.protocol !== "string" || typeof e.address !== "string") {
      return undefined;
    }
    const source_map: SourceMapEntry[] = [];
    if (Array.isArray(e.source_map)) {
      for (const m of e.source_map) {
        if (isObject(m) && typeof m.origin === "string" && typeof m.from === "string" && typeof m.to === "string") {
          source_map.push({ origin: m.origin, from: m.from, to: m.to });
        }
      }
    }
    endpoints.push({
      name: e.name,
      protocol: e.protocol,
      address: e.address,
      dial: e.dial === true,
      source_map,
      program: typeof e.program === "string" && e.program ? e.program : null,
    });
  }
  return { addr: v.addr, invocation: v.invocation, sandbox: v.sandbox, endpoints };
}

// Identifies "the same button" across clicks.
export function runKey(row: Row): string {
  return JSON.stringify([row.addr, row.argv]);
}

// The lens title: the row's doc title, with the extension's own run or debug
// affordance in front.
export function lensTitle(row: Row): string {
  return `${isDebugRow(row) ? "$(debug-alt)" : "$(play)"} ${row.title}`;
}

// The argv as a shell line, for tooltips and pickers only (a click runs the
// argv itself, never this text).
export function commandLine(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.split("'").join(`'\\''`)}'`)).join(" ");
}

// The process a run's terminal starts: a POSIX shell that prints which row
// runs and the command, then execs `argv` unchanged (the same process, so the
// same exit code and the same signals). The terminal runs share is cleared
// before each run, and VS Code's own echo of the command goes with it, so the
// run prints its header itself.
export function withHeader(row: Row, argv: string[]): string[] {
  const header = `\x1b[1m▶ ${row.title}\x1b[22m  ${row.addr}\n\x1b[2m$ ${commandLine(argv)}\x1b[22m\n`;
  return ["/bin/sh", "-c", 'printf "%s\\n" "$1"; shift; exec "$@"', "heph", header, ...argv];
}

export function rowTooltip(row: Row): string {
  const lines = [row.addr, commandLine(row.argv)];
  if (row.entrypoint && !row.cached) {
    lines.push("Runs in your environment, uncached.");
  }
  for (const e of row.endpoints) {
    const how = e.dial ? "dials" : "listens on";
    const attach = !e.dial && attachPlan(e.protocol, e.port) ? ", attached on a free port" : "";
    lines.push(`Endpoint ${e.name} (${e.protocol}): ${how} 127.0.0.1:${e.port} by default${attach}`);
  }
  return lines.join("\n");
}

// The debug row that debugs what `row` runs: the one placed at the same
// line and symbol (for a file row, the first file-level debug row).
export function debugCounterpart(rows: Row[], row: Row): Row | undefined {
  if (isDebugRow(row)) {
    return row;
  }
  return rows.find((r) => isDebugRow(r) && r.at.line === row.at.line && r.at.symbol === row.at.symbol);
}

// The Test Explorer's tree for one file, from its rows:
//
//   file
//   ├── <title>               a file or line row
//   └── <title> //pkg:name    the symbol rows of one target, grouped
//       └── <symbol>          one per symbol row, on its range
//
// Debug rows are left out: the Debug profile reaches them through
// `debugCounterpart`. Ids are unique among siblings, which is all VS Code
// needs (it joins them along the tree).
export interface TestNode {
  id: string;
  label: string;
  description?: string;
  // 0-based; `undefined` covers the whole file.
  lines?: { start: number; end: number };
  row?: Row;
  children: TestNode[];
}

function targetName(row: Row): string | undefined {
  return row.target ? `//${row.target.package}:${row.target.name}` : undefined;
}

function uniqueIds(nodes: TestNode[]): TestNode[] {
  const seen = new Map<string, number>();
  for (const n of nodes) {
    const k = seen.get(n.id) ?? 0;
    seen.set(n.id, k + 1);
    if (k) {
      n.id = `${n.id} #${k}`;
    }
  }
  return nodes;
}

export function testTree(ft: FileTargets): TestNode[] {
  const out: TestNode[] = [];
  const groups = new Map<string, TestNode>();
  for (const row of ft.rows) {
    if (isDebugRow(row)) {
      continue;
    }
    const lines = rowLines(row);
    if (row.at.symbol === null || !lines) {
      out.push({
        id: `${row.addr}@${row.at.line ?? "file"}`,
        label: row.title,
        description: lines ? `${row.addr} · line ${lines.start + 1}` : row.addr,
        lines,
        row,
        children: [],
      });
      continue;
    }
    const name = targetName(row);
    const key = JSON.stringify([row.title, name ?? ""]);
    let group = groups.get(key);
    if (!group) {
      group = { id: `${row.title} ${name ?? ""}`.trim(), label: row.title, description: name, children: [] };
      groups.set(key, group);
      out.push(group);
    }
    group.children.push({
      id: `${row.at.symbol}:${row.at.line}`,
      label: row.at.symbol,
      description: row.addr,
      lines,
      row,
      children: [],
    });
  }
  for (const g of groups.values()) {
    g.children.sort((a, b) => a.lines!.start - b.lines!.start);
    uniqueIds(g.children);
  }
  return uniqueIds(out);
}

export interface DebuggerExtension {
  id: string;
  name: string;
  output?: string;
}

export interface AttachPlan {
  // The debug configuration, without `name`.
  config: { type: string; request: string; [key: string]: unknown };
  // The extension that contributes `config.type`, when one is needed, and the
  // Output channel it logs to when that is not its name.
  extension?: DebuggerExtension;
  // How the client learns the server is up. `connect`: a TCP connection that
  // closes at once, which the label's servers take (delve under
  // `--accept-multiclient`, which the label requires). `listen`: the port's
  // listening state, read without connecting, for a server that serves one
  // session and would spend it on a probe (gdbserver, debugserver).
  ready: "connect" | "listen";
}

function sourceMapEntry(prep: PreparedEndpoint | undefined, origin: string): SourceMapEntry | undefined {
  return prep?.source_map.find((m) => m.origin === origin);
}

// The prefix itself, with exactly one trailing slash, so `/repo` never
// matches `/repo2`.
function dir(p: string): string {
  return p.replace(/\/+$/, "") + "/";
}

// lldb's command line takes a double-quoted word with `\` and `"` escaped.
function lldbQuote(s: string): string {
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

// The attach configuration for one label, on 127.0.0.1:port, with the paths
// `--prepare` gave (`prep`) when there are any: source maps and the program.
// Built from the label, the port and heph's paths alone; nothing from a BUILD
// file reaches it verbatim. `undefined` for a label this extension does not
// know (the label is an open string). The table mirrors the labels in heph's
// `docs/ATTACH.md`.
export function attachPlan(protocol: string, port: number, prep?: PreparedEndpoint): AttachPlan | undefined {
  const host = "127.0.0.1";
  const relative = sourceMapEntry(prep, "relative");
  const invocation = sourceMapEntry(prep, "invocation");
  switch (protocol) {
    case "delve": {
      // plugin-go compiles with `-trimpath=<sandbox ws>`, so the binary names
      // files relative to the workspace. vscode-go's rules are local → remote,
      // the first match wins, and remote → local reverses them.
      const substitutePath: { from: string; to: string }[] = [];
      if (relative) {
        substitutePath.push({ from: dir(relative.to), to: relative.from });
      }
      if (invocation) {
        substitutePath.push({ from: dir(invocation.to), to: dir(invocation.from) });
      }
      return {
        config: {
          type: "go",
          request: "attach",
          mode: "remote",
          host,
          port,
          ...(substitutePath.length ? { substitutePath } : {}),
        },
        extension: { id: "golang.go", name: "Go" },
        ready: "connect",
      };
    }
    case "v8-inspector":
      // Node and Deno, run in the invocation sandbox.
      return {
        config: {
          type: "node",
          request: "attach",
          address: host,
          port,
          ...(invocation ? { localRoot: invocation.to, remoteRoot: invocation.from } : {}),
        },
        ready: "connect",
      };
    case "chrome-devtools":
      // A browser's remote debugging port (vitest's browser mode). js-debug's
      // `pathMapping` maps what the browser loads to local folders: the
      // sandbox's absolute paths, and vite's `/@fs/<absolute path>` URLs for
      // the same files.
      return {
        config: {
          type: "chrome",
          request: "attach",
          address: host,
          port,
          ...(invocation
            ? {
                pathMapping: {
                  [dir(invocation.from)]: dir(invocation.to),
                  [`/@fs${dir(invocation.from)}`]: dir(invocation.to),
                },
              }
            : {}),
        },
        ready: "connect",
      };
    case "bun-inspector":
      // The label fixes the WebSocket path to /heph.
      return {
        config: { type: "bun", request: "attach", url: `ws://${host}:${port}/heph` },
        extension: { id: "oven.bun-vscode", name: "Bun" },
        ready: "connect",
      };
    case "debugpy":
      return {
        config: {
          type: "debugpy",
          request: "attach",
          connect: { host, port },
          ...(invocation ? { pathMappings: [{ localRoot: invocation.to, remoteRoot: invocation.from }] } : {}),
        },
        extension: { id: "ms-python.debugpy", name: "Python Debugger" },
        ready: "connect",
      };
    case "gdb-remote":
      // gdbserver, or Apple's debugserver on macOS, through CodeLLDB. Its
      // relative paths resolve against `relativePathBase`.
      return {
        config: {
          type: "lldb",
          request: "custom",
          targetCreateCommands: prep?.program ? [`target create ${lldbQuote(prep.program)}`] : [],
          processCreateCommands: [`gdb-remote ${host}:${port}`],
          ...(relative ? { relativePathBase: relative.to } : {}),
          ...(invocation ? { sourceMap: { [invocation.from]: invocation.to } } : {}),
        },
        extension: { id: "vadimcn.vscode-lldb", name: "CodeLLDB", output: "LLDB" },
        ready: "listen",
      };
    case "dap":
      // Any DAP server over TCP: VS Code speaks to it directly (the `heph`
      // debug type's adapter factory connects to the port). Not in heph's
      // label table yet.
      return { config: { type: "heph", request: "attach", hephAdapter: { port } }, ready: "connect" };
    default:
      return undefined;
  }
}

// Why a file has no button, for the "nothing to run" message.
export function skippedNote(ft: FileTargets): string {
  const reasons = [...new Set(ft.skipped.map((s) => s.reason))];
  return reasons.length ? ` (skipped: ${reasons.join(", ")})` : "";
}

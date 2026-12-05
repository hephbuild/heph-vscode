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

export interface DebugSpec {
  // Open string: "delve", "debugpy", "v8-inspector", "gdbserver", "dap", …
  protocol: string;
  // The param a click binds to the port it picked: `--param <port_param>=N`.
  port_param: string;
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
  debug: DebugSpec | null;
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

// `heph run --param`'s name rule (`ParamName`). A port param that breaks it
// would put something other than a param name on the command line.
const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/;
// `debug.protocol`'s rule.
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

function parseDebug(v: unknown): DebugSpec | null | undefined {
  if (v === null || v === undefined) {
    return null;
  }
  if (
    !isObject(v) ||
    typeof v.protocol !== "string" ||
    !PROTOCOL.test(v.protocol) ||
    typeof v.port_param !== "string" ||
    !PARAM_NAME.test(v.port_param)
  ) {
    return undefined;
  }
  return { protocol: v.protocol, port_param: v.port_param };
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
  const at = parseAt(v.at);
  const debug = parseDebug(v.debug);
  if (!at || debug === undefined) {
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
    debug,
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

// The argv a debug click runs: the row's, plus `--param <port_param>=<port>`
// and nothing else. heph takes trailing args only after `--`, so the param
// goes before one when the row has it.
export function debugArgv(row: Row, port: number): string[] {
  if (!row.debug) {
    return row.argv.slice();
  }
  const param = ["--param", `${row.debug.port_param}=${port}`];
  const dashes = row.argv.indexOf("--");
  if (dashes < 0) {
    return [...row.argv, ...param];
  }
  return [...row.argv.slice(0, dashes), ...param, ...row.argv.slice(dashes)];
}

// Identifies "the same button" across clicks.
export function runKey(row: Row): string {
  return JSON.stringify([row.addr, row.argv]);
}

// The lens title: the row's doc title, with the extension's own run or debug
// affordance in front.
export function lensTitle(row: Row): string {
  return `${row.debug ? "$(debug-alt)" : "$(play)"} ${row.title}`;
}

// The argv as a shell line, for tooltips and pickers only (a click runs the
// argv itself, never this text).
export function commandLine(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.split("'").join(`'\\''`)}'`)).join(" ");
}

export function rowTooltip(row: Row): string {
  const lines = [row.addr, commandLine(row.argv)];
  if (row.entrypoint && !row.cached) {
    lines.push("Runs in your environment, uncached.");
  }
  if (row.debug) {
    lines.push(`Debug: ${row.debug.protocol}, on a free port (--param ${row.debug.port_param}=…)`);
  }
  return lines.join("\n");
}

// The `debug` row that debugs what `row` runs: the one placed at the same
// line and symbol (for a file row, the first file-level debug row).
export function debugCounterpart(rows: Row[], row: Row): Row | undefined {
  if (row.debug) {
    return row;
  }
  return rows.find((r) => r.debug && r.at.line === row.at.line && r.at.symbol === row.at.symbol);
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
    if (row.debug) {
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

export interface AttachPlan {
  // The debug configuration, without `name`.
  config: { type: string; request: string; [key: string]: unknown };
  // The extension that contributes `config.type`, when one is needed.
  extension?: { id: string; name: string };
}

// The attach configuration for a debug server listening on 127.0.0.1:port,
// built from the protocol and the port alone: nothing from a BUILD file
// reaches it verbatim. `undefined` for a protocol this extension does not
// know (the protocol is an open string).
export function attachPlan(protocol: string, port: number): AttachPlan | undefined {
  const host = "127.0.0.1";
  switch (protocol) {
    case "delve":
      return {
        config: { type: "go", request: "attach", mode: "remote", host, port },
        extension: { id: "golang.go", name: "Go" },
      };
    case "v8-inspector":
      return { config: { type: "node", request: "attach", address: host, port } };
    case "debugpy":
      return {
        config: { type: "debugpy", request: "attach", connect: { host, port } },
        extension: { id: "ms-python.debugpy", name: "Python Debugger" },
      };
    case "gdbserver":
      // CodeLLDB connects without a local binary; cppdbg needs `program`,
      // which a row does not carry.
      return {
        config: {
          type: "lldb",
          request: "custom",
          targetCreateCommands: [],
          processCreateCommands: [`gdb-remote ${host}:${port}`],
        },
        extension: { id: "vadimcn.vscode-lldb", name: "CodeLLDB" },
      };
    case "dap":
      // Any DAP server: VS Code speaks to it directly (the `heph` debug
      // type's adapter factory connects to the port).
      return { config: { type: "heph", request: "attach", hephAdapter: { port } } };
    default:
      return undefined;
  }
}

// Why a file has no button, for the "nothing to run" message.
export function skippedNote(ft: FileTargets): string {
  const reasons = [...new Set(ft.skipped.map((s) => s.reason))];
  return reasons.length ? ` (skipped: ${reasons.join(", ")})` : "";
}

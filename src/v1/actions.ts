// The rows heph serves for a file (`heph/fileActions`, `heph inspect file
// --json`): which targets act on it, and the exact argv each button runs.
// Pure data and helpers; nothing here talks to VS Code's UI or runs anything.
//
// Contract (target annotations spec, "Surfaces"): every row field is always
// present, rows and `skipped` reasons and the `source`/`scope` values are
// additive-only. So unknown fields are ignored, an unknown `scope` shows every
// button, an unknown skip reason is a skip with no detail, and a row that does
// not have the shape a click needs (a non-empty string argv) is dropped.

export type ActionKind = "test" | "run" | "debug";

export interface PathMapping {
  // The path the program reports (its build or sandbox path).
  from: string;
  // The path in the workspace.
  to: string;
}

export interface DebugInfo {
  protocol: string;
  // "tcp" (default) or "stdio".
  transport: string;
  path_map: PathMapping[];
}

export interface SymbolAction {
  name: string;
  // 0-based, as LSP positions count lines.
  line: number;
  label: string;
  command: string[];
  port_slots: number[];
  command_text?: string;
}

export interface ActionRow {
  addr: string;
  action: string;
  label: string;
  scope: string;
  source?: string;
  command: string[];
  port_slots: number[];
  command_text?: string;
  env: Record<string, string>;
  debug: DebugInfo | null;
  truncated: boolean;
  symbols: SymbolAction[];
}

export interface Skipped {
  reason: string;
  [field: string]: unknown;
}

export interface FileActions {
  rows: ActionRow[];
  skipped: Skipped[];
}

// One click: a row's file-level command, or one of its symbols'.
export interface Runnable {
  addr: string;
  action: string;
  // What the button says, e.g. "test file" or "run test TestCharge".
  label: string;
  command: string[];
  port_slots: number[];
  command_text?: string;
  debug: DebugInfo | null;
  symbol?: string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : undefined;
}

function argv(v: unknown): string[] | undefined {
  const a = stringArray(v);
  return a && a.length > 0 ? a : undefined;
}

// Indices into `command`; any out of range makes the argv unusable, since
// the port would go to the wrong place or nowhere.
function portSlots(v: unknown, command: string[]): number[] | undefined {
  if (v === undefined || v === null) {
    return [];
  }
  if (!Array.isArray(v)) {
    return undefined;
  }
  for (const i of v) {
    if (!Number.isInteger(i) || i < 0 || i >= command.length) {
      return undefined;
    }
  }
  return v as number[];
}

function parseDebug(v: unknown): DebugInfo | null {
  if (!isObject(v) || typeof v.protocol !== "string") {
    return null;
  }
  const pathMap: PathMapping[] = [];
  if (Array.isArray(v.path_map)) {
    for (const m of v.path_map) {
      if (isObject(m) && typeof m.from === "string" && typeof m.to === "string") {
        pathMap.push({ from: m.from, to: m.to });
      }
    }
  }
  return {
    protocol: v.protocol,
    transport: typeof v.transport === "string" ? v.transport : "tcp",
    path_map: pathMap,
  };
}

function parseSymbol(v: unknown, action: string): SymbolAction | undefined {
  if (!isObject(v) || typeof v.name !== "string") {
    return undefined;
  }
  if (!Number.isInteger(v.line) || (v.line as number) < 0) {
    return undefined;
  }
  const command = argv(v.command);
  if (!command) {
    return undefined;
  }
  const slots = portSlots(v.port_slots, command);
  if (!slots) {
    return undefined;
  }
  return {
    name: v.name,
    line: v.line as number,
    label: typeof v.label === "string" && v.label ? v.label : action,
    command,
    port_slots: slots,
    command_text: typeof v.command_text === "string" ? v.command_text : undefined,
  };
}

export function parseRow(v: unknown): ActionRow | undefined {
  if (!isObject(v) || typeof v.addr !== "string" || typeof v.action !== "string") {
    return undefined;
  }
  const command = argv(v.command);
  if (!command) {
    return undefined;
  }
  const slots = portSlots(v.port_slots, command);
  if (!slots) {
    return undefined;
  }
  const env: Record<string, string> = {};
  if (isObject(v.env)) {
    for (const [k, val] of Object.entries(v.env)) {
      if (typeof val === "string") {
        env[k] = val;
      }
    }
  }
  const symbols: SymbolAction[] = [];
  if (Array.isArray(v.symbols)) {
    for (const s of v.symbols) {
      const parsed = parseSymbol(s, v.action);
      if (parsed) {
        symbols.push(parsed);
      }
    }
  }
  return {
    addr: v.addr,
    action: v.action,
    label: typeof v.label === "string" && v.label ? v.label : v.action,
    scope: typeof v.scope === "string" ? v.scope : "file",
    source: typeof v.source === "string" ? v.source : undefined,
    command,
    port_slots: slots,
    command_text: typeof v.command_text === "string" ? v.command_text : undefined,
    env,
    debug: parseDebug(v.debug),
    truncated: v.truncated === true,
    symbols,
  };
}

// `undefined` when `v` is not `{rows, skipped}` at all; otherwise the rows
// that can be clicked.
export function parseFileActions(v: unknown): FileActions | undefined {
  if (!isObject(v) || !Array.isArray(v.rows)) {
    return undefined;
  }
  const rows: ActionRow[] = [];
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

export const EMPTY: FileActions = { rows: [], skipped: [] };

// Which buttons a row gets. An unknown scope (additive-only) shows both.
export function showsFileButton(row: ActionRow): boolean {
  return row.scope !== "symbols";
}

export function showsSymbolButtons(row: ActionRow): boolean {
  return row.scope !== "file";
}

export function runnableOf(row: ActionRow, symbol?: SymbolAction): Runnable {
  if (!symbol) {
    return {
      addr: row.addr,
      action: row.action,
      label: row.label,
      command: row.command,
      port_slots: row.port_slots,
      command_text: row.command_text,
      debug: row.debug,
    };
  }
  return {
    addr: row.addr,
    action: row.action,
    label: `${symbol.label} ${symbol.name}`,
    command: symbol.command,
    port_slots: symbol.port_slots,
    command_text: symbol.command_text,
    debug: row.debug,
    symbol: symbol.name,
  };
}

// `heph.runAction`'s arguments: the row, as the language server's lenses send
// it, optionally followed by the symbol (the object, its index or its name)
// when the click is on a symbol's button.
export function runnableFromArgs(rowArg: unknown, symbolArg?: unknown): Runnable | undefined {
  const row = parseRow(rowArg);
  if (!row) {
    return undefined;
  }
  if (symbolArg === undefined || symbolArg === null) {
    return runnableOf(row);
  }
  let symbol: SymbolAction | undefined;
  if (typeof symbolArg === "number") {
    symbol = row.symbols[symbolArg];
  } else if (typeof symbolArg === "string") {
    symbol = row.symbols.find((s) => s.name === symbolArg);
  } else {
    symbol = parseSymbol(symbolArg, row.action);
  }
  return symbol ? runnableOf(row, symbol) : undefined;
}

// Rule: `{port}` is replaced in the listed elements only, never elsewhere.
export function fillPort(command: string[], slots: number[], port: number): string[] {
  const out = command.slice();
  for (const i of slots) {
    out[i] = out[i].split("{port}").join(String(port));
  }
  return out;
}

// Identifies "the same button" across clicks: the argv before the port is
// filled.
export function runKey(r: Runnable): string {
  return JSON.stringify([r.addr, r.command]);
}

export function actionIcon(action: string): string {
  switch (action) {
    case "test":
      return "$(beaker)";
    case "debug":
      return "$(debug-alt)";
    default:
      return "$(play)";
  }
}

export function commandText(r: { command: string[]; command_text?: string }): string {
  return r.command_text ?? r.command.join(" ");
}

// One button: a row's file-level command (at line 0) or a symbol's.
export interface ActionEntry {
  line: number;
  row: ActionRow;
  symbol?: SymbolAction;
}

export function entryTitle(e: ActionEntry): string {
  return `${actionIcon(e.row.action)} ${e.symbol ? e.symbol.label : e.row.label}`;
}

// Every button the rows make, in the server's order (file-level first, then
// by line), optionally only some actions.
export function entries(fa: FileActions, actions?: ReadonlySet<string>): ActionEntry[] {
  const out: ActionEntry[] = [];
  const keep = (r: ActionRow) => !actions || actions.has(r.action);
  for (const row of fa.rows) {
    if (keep(row) && showsFileButton(row)) {
      out.push({ line: 0, row });
    }
  }
  const symbolEntries: ActionEntry[] = [];
  for (const row of fa.rows) {
    if (keep(row) && showsSymbolButtons(row)) {
      for (const symbol of row.symbols) {
        symbolEntries.push({ line: symbol.line, row, symbol });
      }
    }
  }
  // Stable: rows keep their order within a line.
  symbolEntries.sort((a, b) => a.line - b.line);
  return out.concat(symbolEntries);
}

export type LensItem =
  | { kind: "one"; line: number; entry: ActionEntry }
  | { kind: "more"; line: number; entries: ActionEntry[] };

// One lens per button, except that a line with more than `max` buttons shows
// the first `max - 1` and a "⋯ N more" lens that opens a picker on the rest.
export function layoutLenses(list: ActionEntry[], max = 3): LensItem[] {
  const byLine = new Map<number, ActionEntry[]>();
  for (const e of list) {
    const l = byLine.get(e.line) ?? [];
    l.push(e);
    byLine.set(e.line, l);
  }
  const out: LensItem[] = [];
  for (const [line, es] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
    if (es.length <= max) {
      out.push(...es.map((entry): LensItem => ({ kind: "one", line, entry })));
      continue;
    }
    const shown = Math.max(1, max - 1);
    out.push(...es.slice(0, shown).map((entry): LensItem => ({ kind: "one", line, entry })));
    out.push({ kind: "more", line, entries: es.slice(shown) });
  }
  return out;
}

// The symbol buttons of the symbol the cursor is in: the nearest symbol line
// at or above `line`. A line pattern only knows where a symbol starts, so
// "in" means "after its start and before the next one".
export function entriesAtLine(list: ActionEntry[], line: number): ActionEntry[] {
  let best = -1;
  for (const e of list) {
    if (e.symbol && e.line <= line && e.line > best) {
      best = e.line;
    }
  }
  return best < 0 ? [] : list.filter((e) => e.symbol && e.line === best);
}

// The `debug` row that debugs what a `test` button runs: the same symbol
// name, or for a file-level button the first file-level debug row.
export function debugCounterpart(fa: FileActions, symbol?: string): Runnable | undefined {
  for (const row of fa.rows) {
    if (row.action !== "debug") {
      continue;
    }
    if (symbol === undefined) {
      if (showsFileButton(row)) {
        return runnableOf(row);
      }
    } else if (showsSymbolButtons(row)) {
      const s = row.symbols.find((x) => x.name === symbol);
      if (s) {
        return runnableOf(row, s);
      }
    }
  }
  return undefined;
}

export interface AttachPlan {
  // The debug configuration, without `name`.
  config: { type: string; request: string; [key: string]: unknown };
  // The extension that contributes `config.type`, when one is needed.
  extension?: { id: string; name: string };
}

// The attach configuration for a debug server listening on 127.0.0.1:port.
// Built from the protocol, the port and the path map alone: nothing from a
// BUILD file reaches it verbatim (I7). `undefined` for an unknown protocol.
export function attachPlan(debug: DebugInfo, port: number): AttachPlan | undefined {
  const host = "127.0.0.1";
  const map = debug.path_map;
  switch (debug.protocol) {
    case "delve":
      return {
        config: {
          type: "go",
          request: "attach",
          mode: "remote",
          host,
          port,
          // The Go extension's `from` is the local path, `to` the remote one.
          ...(map.length ? { substitutePath: map.map((m) => ({ from: m.to, to: m.from })) } : {}),
        },
        extension: { id: "golang.go", name: "Go" },
      };
    case "v8-inspector":
      return {
        config: {
          type: "node",
          request: "attach",
          address: host,
          port,
          // js-debug takes one root pair.
          ...(map.length ? { localRoot: map[0].to, remoteRoot: map[0].from } : {}),
        },
      };
    case "debugpy":
      return {
        config: {
          type: "debugpy",
          request: "attach",
          connect: { host, port },
          ...(map.length
            ? { pathMappings: map.map((m) => ({ localRoot: m.to, remoteRoot: m.from })) }
            : {}),
        },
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
          ...(map.length ? { sourceMap: Object.fromEntries(map.map((m) => [m.from, m.to])) } : {}),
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

// Over stdio VS Code speaks DAP to the process itself; protocols that are not
// DAP on the wire cannot go that way.
export function stdioSpeaksDap(protocol: string): boolean {
  return protocol !== "v8-inspector" && protocol !== "gdbserver";
}

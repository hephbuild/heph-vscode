import * as vscode from "vscode";
import { z } from "zod";
import { HephActivity } from "./activity";
import { runHeph } from "./cli";
import { AddrItem, targetName } from "./addrsearch";
import { addressLinks, renderValue } from "./render";
import { jsonList } from "./schema";
import { trackFeature } from "../telemetry";

// What heph says about one target, as read-only documents: each is the JSON
// of one `heph inspect <section> <addr>`, laid out by `renderValue` or as it
// came. The extension knows which questions to ask, not what is in the
// answers, which depends on heph's version and the target's plugins.
//
// Lenses at the top switch section; every target address is a link to that
// target's own document.

export const SCHEME = "heph-inspect";
// Internal: opens a document (`OpenArgs`), run by the lenses and links.
export const OPEN_COMMAND = "heph.v1.inspect.open";
// Internal: stops what a document (`Inspected`) waits for, run by its lens.
export const CANCEL_COMMAND = "heph.v1.inspect.cancel";

// Internal: inspects what a button is about (`TargetsArgs`), run by the lens
// beside it. Several targets open the picker.
export const TARGETS_COMMAND = "heph.v1.inspect.targets";

const TargetsArgs = z.object({
  items: z
    .array(z.object({ addr: z.string(), title: z.string().optional(), call: z.string().optional() }))
    .min(1),
  // The file the lens is in.
  uri: z.string(),
});

export function parseTargets(v: unknown): z.infer<typeof TargetsArgs> | undefined {
  return TargetsArgs.safeParse(v).data;
}

export function inspectLens(range: vscode.Range, items: AddrItem[], uri: vscode.Uri): vscode.CodeLens {
  const args: z.input<typeof TargetsArgs> = { items, uri: uri.toString() };
  return new vscode.CodeLens(range, {
    title: "$(info) inspect",
    tooltip: `Spec, definition and dependencies of ${items.length === 1 ? items[0].addr : `one of ${items.length} targets`}`,
    command: TARGETS_COMMAND,
    arguments: [args],
  });
}

// Only questions that build nothing by themselves: not `outputs`, `hashin` or
// `hashout`. `spec` and `def` print JSON without `--json`, which older hephs
// refuse there.
const SECTIONS = new Map<string, { args: (addr: string) => string[]; tooltip: string }>([
  ["spec", { args: (a) => ["inspect", "spec", a], tooltip: "As its provider supplies it" }],
  ["def", { args: (a) => ["inspect", "def", a], tooltip: "As its driver resolves it: inputs, outputs, sandbox" }],
  ["deps", { args: (a) => ["inspect", "deps", a, "--json"], tooltip: "What it depends on" }],
  ["revdeps", { args: (a) => ["inspect", "revdeps", a, "--json"], tooltip: "What depends on it" }],
]);

// How long a command runs before a notification says so. There is no timeout:
// `revdeps` looks at the whole workspace, and only the user knows how long that
// is worth.
const NOTIFY_MS = 1000;
// How long a document may take to open before it says it is being asked for.
const PLACEHOLDER_MS = 300;
const STDERR_LINES = 30;

// From a URI or a command link, which anything may have written.
const InspectedSchema = z.object({
  // An argument's value holds spaces only when quoted: `//a:t@test="a b"`.
  addr: z.string().regex(/^\/\/[^\s:]*:(?:[^\s"]|"(?:[^"\\\r\n]|\\.)*")+$/),
  section: z.string().refine((s) => SECTIONS.has(s)),
  // The JSON as heph printed it, indented.
  raw: z.boolean().default(false),
  // Where heph runs: a workspace folder.
  cwd: z.string().refine((c) => vscode.workspace.workspaceFolders?.some((f) => f.uri.fsPath === c) ?? false),
});

export type Inspected = z.infer<typeof InspectedSchema>;

const OpenArgs = InspectedSchema.extend({
  from: z.enum(["lens", "link"]).default("lens"),
  refresh: z.boolean().default(true),
});

export function parseInspected(v: unknown): Inspected | undefined {
  return InspectedSchema.safeParse(v).data;
}

// The path is the tab's title and, by its extension, the language; the query
// is what counts.
export function inspectUri({ addr, section, raw, cwd }: Inspected): vscode.Uri {
  const pkg = addr.slice(1, addr.indexOf(":"));
  const name = addr.slice(addr.indexOf(":") + 1).replace(/[/\\]/g, "_");
  return vscode.Uri.from({
    scheme: SCHEME,
    path: `${pkg === "/" ? "" : pkg}/${name}.${section}.${raw ? "json" : "yaml"}`,
    query: JSON.stringify({ addr, section, raw, cwd }),
  });
}

export function parseInspectUri(uri: vscode.Uri): Inspected | undefined {
  if (uri.scheme !== SCHEME) {
    return undefined;
  }
  try {
    return parseInspected(JSON.parse(uri.query));
  } catch {
    return undefined;
  }
}

const comment = (text: string) => text.split(/\r?\n/).map((l) => `# ${l}`.trimEnd()).join("\n");

export function errorText(command: string, why: string, stderr: string): string {
  const said = stderr
    .trim()
    .split("\n")
    // Printed for every command, error or not.
    .filter((l) => l && !l.startsWith("heph: session "))
    .slice(-STDERR_LINES);
  return comment([`${command} ${why}`, "", ...said].join("\n").trimEnd()) + "\n";
}

interface Answer {
  readable: string;
  raw: string;
}

export function answerText(command: string, stdout: string, at: Date): Answer {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    // Not what was asked for, but it may still say something.
    const text = `${comment(`${command} did not print JSON:`)}\n${stdout}`;
    return { readable: text, raw: text };
  }
  const header = `# ${command} · ${at.toLocaleTimeString()}\n`;
  const none = Array.isArray(value) && !value.length;
  return {
    readable: header + (none ? "[]  # none\n" : renderValue(value)),
    raw: JSON.stringify(value, null, 2) + "\n",
  };
}

// What a failed command found before or despite its failure: heph prints a
// list it could not complete without the closing `]`. `revdeps` ends this way
// whenever some target of the workspace does not resolve, one with a
// parameter to fill in included. Undefined when there is nothing to show.
export function partialList(stdout: string): unknown[] | undefined {
  const items = jsonList(stdout);
  return items.length ? items : undefined;
}

interface Entry {
  cts: vscode.CancellationTokenSource;
  promise: Promise<void>;
  answer?: Answer;
}

const keyOf = (i: Inspected) => JSON.stringify([i.cwd, i.section, i.addr]);

export class InspectView
  implements vscode.TextDocumentContentProvider, vscode.CodeLensProvider, vscode.DocumentLinkProvider, vscode.Disposable
{
  // By question: the readable and raw documents share an answer, kept while
  // either is open.
  private readonly entries = new Map<string, Entry>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly lensesChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensesChanged.event;
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly activity: HephActivity) {
    this.disposables = [
      this.changed,
      this.lensesChanged,
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this),
      vscode.languages.registerCodeLensProvider({ scheme: SCHEME }, this),
      vscode.languages.registerDocumentLinkProvider({ scheme: SCHEME }, this),
      vscode.commands.registerCommand(OPEN_COMMAND, async (args: unknown) => {
        const parsed = OpenArgs.safeParse(args).data;
        if (parsed) {
          const { from, refresh, ...what } = parsed;
          await this.open(what, from, refresh);
        }
      }),
      vscode.commands.registerCommand(CANCEL_COMMAND, (args: unknown) => {
        const what = parseInspected(args);
        if (what) {
          this.cancel(what, "lens");
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const what = parseInspectUri(doc.uri);
        if (what && !this.documents(keyOf(what)).length) {
          this.drop(keyOf(what));
        }
      }),
    ];
  }

  // From anywhere that names a target: `from` says where, for telemetry.
  inspect(addr: string, cwd: string, from: string): Promise<void> {
    return this.open({ addr, section: "spec", raw: false, cwd }, from, true);
  }

  // Asks heph again, unless told that the answer at hand will do.
  private async open(what: Inspected, from: string, refresh: boolean): Promise<void> {
    trackFeature("inspect_target", from, { section: what.section, raw: what.raw });
    if (refresh) {
      this.refresh(keyOf(what));
    }
    const doc = await vscode.workspace.openTextDocument(inspectUri(what));
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  // The document stays, and says so.
  private cancel(what: Inspected, from: string): void {
    const entry = this.entries.get(keyOf(what));
    if (entry && !entry.answer) {
      trackFeature("cancel_inspect", from, { section: what.section });
      entry.cts.cancel();
    }
  }

  // Another heph answers now.
  refreshAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.refresh(key);
    }
  }

  private refresh(key: string): void {
    this.drop(key);
    this.fire(key);
  }

  private drop(key: string): void {
    this.entries.get(key)?.cts.cancel();
    this.entries.delete(key);
  }

  private documents(key: string): vscode.TextDocument[] {
    return vscode.workspace.textDocuments.filter((d) => {
      const what = d.isClosed ? undefined : parseInspectUri(d.uri);
      return what !== undefined && keyOf(what) === key;
    });
  }

  private fire(key: string): void {
    for (const doc of this.documents(key)) {
      this.changed.fire(doc.uri);
    }
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const what = parseInspectUri(uri);
    if (!what) {
      return "# Not a target of this workspace\n";
    }
    const entry = this.ask(what);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      entry.promise,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, PLACEHOLDER_MS))),
    ]);
    clearTimeout(timer);
    const current = this.entries.get(keyOf(what));
    if (current !== entry) {
      // Dropped meanwhile: closed, or asked again.
      return current ? this.provideTextDocumentContent(uri) : "";
    }
    if (entry.answer) {
      return what.raw ? entry.answer.raw : entry.answer.readable;
    }
    void entry.promise.then(() => {
      if (this.entries.get(keyOf(what)) === entry) {
        this.changed.fire(uri);
      }
    });
    return `# Running ${commandOf(what)} …\n`;
  }

  private ask(what: Inspected): Entry {
    const key = keyOf(what);
    const known = this.entries.get(key);
    if (known) {
      return known;
    }
    const entry: Entry = { cts: new vscode.CancellationTokenSource(), promise: Promise.resolve() };
    this.entries.set(key, entry);
    entry.promise = this.run(what, entry.cts.token).then((answer) => {
      entry.answer = answer;
      this.lensesChanged.fire();
    });
    this.lensesChanged.fire();
    this.notify(what, entry);
    return entry;
  }

  // A notification counting the seconds, with a Cancel button, once the
  // command has run for a while; it goes away with it.
  private notify(what: Inspected, entry: Entry): void {
    const started = Date.now();
    const timer = setTimeout(() => {
      void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: commandOf(what), cancellable: true },
        async (progress, token) => {
          const sub = token.onCancellationRequested(() => this.cancel(what, "notification"));
          const tick = () => progress.report({ message: elapsed(Date.now() - started) });
          tick();
          const ticking = setInterval(tick, 1000);
          await entry.promise;
          clearInterval(ticking);
          sub.dispose();
        }
      );
    }, NOTIFY_MS);
    void entry.promise.then(() => clearTimeout(timer));
  }

  // Never rejects: a failure is what the document shows.
  private async run(what: Inspected, token: vscode.CancellationToken): Promise<Answer> {
    const command = commandOf(what);
    const failed = (why: string, stderr = "") => {
      const text = errorText(command, why, stderr);
      return { readable: text, raw: text };
    };
    try {
      const { code, stdout, stderr } = await this.activity.track(
        `${what.section} of ${what.addr}`,
        { auto: false, token },
        (t) => runHeph([...SECTIONS.get(what.section)!.args(what.addr), "--no-tui"], what.cwd, t)
      );
      if (code === 0) {
        return answerText(command, stdout, new Date());
      }
      const why = code === null ? "was killed" : `exited ${code}`;
      const partial = partialList(stdout);
      if (!partial) {
        return failed(why, stderr);
      }
      return {
        readable: `${renderValue(partial)}\n# Incomplete:\n${errorText(command, why, stderr)}`,
        raw: JSON.stringify(partial, null, 2) + "\n",
      };
    } catch (err) {
      if (token.isCancellationRequested) {
        return failed("was cancelled");
      }
      return failed(`failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const what = parseInspectUri(doc.uri);
    if (!what) {
      return [];
    }
    const entry = this.entries.get(keyOf(what));
    const running = entry !== undefined && !entry.answer;
    const top = new vscode.Range(0, 0, 0, 0);
    const lens = (title: string, tooltip: string, to: Partial<Inspected>, refresh = true) =>
      new vscode.CodeLens(top, {
        title,
        tooltip,
        command: OPEN_COMMAND,
        arguments: [{ ...what, ...to, from: "lens", refresh }],
      });
    return [
      ...[...SECTIONS].map(([section, { tooltip }]) =>
        section === what.section
          ? new vscode.CodeLens(top, { title: `[${section}]`, tooltip, command: "" })
          : lens(section, tooltip, { section })
      ),
      ...(running
        ? [
            new vscode.CodeLens(top, { title: "$(sync~spin) running", tooltip: commandOf(what), command: "" }),
            new vscode.CodeLens(top, {
              title: "$(circle-slash) cancel",
              tooltip: "Stop heph",
              command: CANCEL_COMMAND,
              arguments: [what],
            }),
          ]
        : [
            lens("$(refresh) refresh", "Ask heph again", {}),
            what.raw
              ? lens("readable", "Laid out to be read", { raw: false }, false)
              : lens("raw JSON", "The JSON as heph prints it", { raw: true }, false),
          ]),
    ];
  }

  provideDocumentLinks(doc: vscode.TextDocument): vscode.DocumentLink[] {
    const what = parseInspectUri(doc.uri);
    if (!what) {
      return [];
    }
    return addressLinks(doc.getText())
      .filter(({ addr }) => addr !== what.addr)
      .map(({ start, end, addr }) => {
        const args: z.input<typeof OpenArgs> = { ...what, addr, from: "link" };
        const link = new vscode.DocumentLink(
          new vscode.Range(doc.positionAt(start), doc.positionAt(end)),
          vscode.Uri.parse(`command:${OPEN_COMMAND}?${encodeURIComponent(JSON.stringify([args]))}`)
        );
        link.tooltip = `Inspect ${targetName(addr)}`;
        return link;
      });
  }

  dispose(): void {
    for (const key of [...this.entries.keys()]) {
      this.drop(key);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

// `7 s`, `2 min 5 s`.
export function elapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function commandOf(what: Inspected): string {
  return `heph ${SECTIONS.get(what.section)!.args(what.addr).join(" ")}`;
}

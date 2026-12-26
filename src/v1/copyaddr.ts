import * as vscode from "vscode";
import { randomUUID } from "crypto";
import { z } from "zod";
import {
  DocumentSymbol,
  DocumentSymbolRequest,
  ErrorCodes,
  LanguageClient,
  ResponseError,
  WorkDoneProgress,
  WorkDoneProgressBegin,
  WorkDoneProgressReport,
} from "vscode-languageclient/node";
import { HephLanguageClient } from "./lsp";
import { HephActivity } from "./activity";
import { AddrItem, packageLabel } from "./addrsearch";
import { folderOf } from "./cli";
import { PackageTargets, packageTitles, rowTitles } from "./titles";
import { PickerView, createPickerPanel } from "./pickerview";
import { inspectLens } from "./inspect";
import { trackFeature } from "../telemetry";

// `heph: copy target address`: a searchable list of target addresses, the
// chosen one copied to the clipboard; `heph: inspect target` is the same list,
// opening the chosen one in the inspect view, as each row's button does in
// both. The addresses come from the language server:
//
// - an open BUILD file lists the targets it declares, from
//   `textDocument/documentSymbol` (a target is an `Object` symbol named by its
//   address, alone or under the call that declared several);
// - any other file or folder lists its package's targets, from every
//   provider, including packages with no BUILD file, from
//   `heph/packageTargets`. The server works out the package from the URI,
//   since the workspace folder may be a subdirectory of the repo. An older
//   heph gives no docs there: `heph query` does (titles.ts).

export const COMMAND = "heph.v1.copyTargetAddress";
export const INSPECT_COMMAND = "heph.v1.inspectTarget";
// Internal, run by the code lenses: copy one address, or pick among a call's.
export const COPY_COMMAND = "heph.v1.copyAddress";
export const PICK_COMMAND = "heph.v1.pickAddress";
// The second argument of `COMMAND` when the paused lens runs it.
export const LENS = "lens";

const LENS_SETTING = "heph.v1.copyAddr.codelens";

const PACKAGE_TARGETS = "heph/packageTargets";

interface PackageTargetsParams {
  uri: string;
  workDoneToken?: string;
}

type CodeSymbol = vscode.DocumentSymbol | vscode.SymbolInformation;

// The document's text in a range, for telling a doc title from a call.
type TextAt = (range: vscode.Range) => string;

const CALL_MAX = 60;

// A call's source on one line, cut to 60 characters: how heph labels it.
export function compactCall(src: string): string {
  const line = src
    .trim()
    .replace(/\s+/g, " ")
    .replace(/([([{]) /g, "$1")
    .replace(/,? ?([)\]}])/g, "$1");
  const chars = [...line];
  return chars.length > CALL_MAX ? chars.slice(0, CALL_MAX - 1).join("") + "…" : line;
}

// Whether a symbol's detail is heph's label of the call at `src`. Spacing and
// trailing commas are not compared, so that heph may lay it out differently.
export function isCallLabel(detail: string, src: string): boolean {
  const bare = (s: string) => s.replace(/\s/g, "").replace(/,(?=[)\]}])/g, "");
  const label = bare(detail);
  return label.endsWith("…") ? bare(src).startsWith(label.slice(0, -1)) : bare(src) === label;
}

// What the `detail` of a target declared by a call of its own says: heph puts
// the doc's title there or, without a doc, the call.
function describe(detail: string, range: vscode.Range, textAt: TextAt | undefined): Pick<AddrItem, "title" | "call"> {
  const src = textAt?.(range);
  const isCall = src ? isCallLabel(detail, src) : /^[\w.]+\(/.test(detail);
  if (isCall || !detail) {
    return { call: detail || undefined };
  }
  return { title: detail, call: src ? compactCall(src) : undefined };
}

// The addresses among a document's symbols: every `Object`, at any depth.
// A single-target call is the `Object` itself; a call that declared several is
// a `Function` whose children are the `Object`s, their `detail` the doc's
// title if anything.
export function addressesFromSymbols(symbols: CodeSymbol[] | null | undefined, textAt?: TextAt): AddrItem[] {
  const out: AddrItem[] = [];
  const walk = (list: CodeSymbol[], parent?: string) => {
    for (const s of list) {
      // Checked first: `vscode.executeDocumentSymbolProvider` returns
      // objects that are both kinds.
      if ("children" in s) {
        if (s.kind === vscode.SymbolKind.Object) {
          out.push({
            addr: s.name,
            ...(parent === undefined
              ? describe(s.detail, s.range, textAt)
              : { ...(s.detail ? { title: s.detail } : {}), call: parent }),
          });
        }
        walk(s.children, s.name);
      } else if (s.kind === vscode.SymbolKind.Object) {
        out.push({ addr: s.name, call: s.containerName || undefined });
      }
    }
  };
  walk(symbols ?? []);
  return out;
}

export interface LensSpec {
  range: vscode.Range;
  items: AddrItem[];
}

// One lens per top-level symbol that holds addresses: the call that declared
// one target (an `Object`), or a container of several (the call that declared
// them, or the server's container for targets no call in the file placed).
export function lensSpecs(symbols: CodeSymbol[] | null | undefined, textAt?: TextAt): LensSpec[] {
  const out: LensSpec[] = [];
  for (const s of symbols ?? []) {
    if (!("children" in s)) {
      continue;
    }
    const items = addressesFromSymbols([s], textAt);
    if (items.length) {
      out.push({ range: s.range, items });
    }
  }
  return out;
}

export function lensTitle(items: AddrItem[]): string {
  return items.length === 1 ? `copy ${items[0].addr}` : `copy address (${items.length} targets)`;
}

// The text the symbols of `version` were made from, if it still is there.
function textOf(doc: vscode.TextDocument, version: number): TextAt | undefined {
  return doc.version === version ? (range) => doc.getText(range) : undefined;
}

// Straight to the server, past the middleware's pause: callers check it.
async function requestDocumentSymbols(
  client: LanguageClient,
  doc: vscode.TextDocument,
  token: vscode.CancellationToken
): Promise<CodeSymbol[] | undefined> {
  const result = await client.sendRequest(
    DocumentSymbolRequest.type,
    { textDocument: client.code2ProtocolConverter.asTextDocumentIdentifier(doc) },
    token
  );
  if (!result?.length) {
    return undefined;
  }
  return "location" in result[0]
    ? client.protocol2CodeConverter.asSymbolInformations(result as never, token)
    : client.protocol2CodeConverter.asDocumentSymbols(result as DocumentSymbol[], token);
}

const TOAST_MS = 3000;
let closeToast: (() => void) | undefined;

// A notification that goes away by itself, replacing the previous one. VS
// Code has no timeout for messages, but closes a progress notification when
// its task ends.
function toast(message: string): void {
  closeToast?.();
  void vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: message },
    (progress) => {
      // A full bar rather than one running as if work were going on.
      progress.report({ increment: 100 });
      return new Promise<void>((resolve) => {
        closeToast = resolve;
        setTimeout(resolve, TOAST_MS);
      });
    }
  );
}

export async function copyAddress(addr: string): Promise<void> {
  await vscode.env.clipboard.writeText(addr);
  toast(`Copied ${addr}`);
}

interface Listing {
  items: AddrItem[];
  // The placeholder when `items` is empty.
  empty: string;
  // Replaces the picker's title once known.
  title?: string;
  // Doc titles by address, when they come later than the list. Never rejects.
  titles?: Promise<Map<string, string>>;
}

// How long the list waits for its titles, to be shown once and whole.
const TITLES_MS = 300;

type Loader = (
  token: vscode.CancellationToken,
  progress: (message: string) => void
) => Promise<Listing>;

// What Enter does with the chosen target.
export type PickAction = "copy" | "inspect";

export class TargetPicker {
  // The one open, if any.
  private view: PickerView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly lsp: HephLanguageClient,
    private readonly activity: HephActivity,
    private readonly output: vscode.OutputChannel,
    private readonly inspect: (addr: string, cwd: string, from: string) => Promise<void>,
    private readonly reportFailure: (message: string, err: unknown) => Promise<void>
  ) {}

  // `uri` is the explorer's (or editor context menu's) resource; from the
  // command palette it is unset and the active editor's document is used.
  async run(action: PickAction, uri?: vscode.Uri): Promise<void> {
    uri = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      await vscode.window.showErrorMessage(
        "heph: open a file, or right-click a file or folder in the explorer, to list its targets."
      );
      return;
    }

    const key = uri.toString();
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    const rel = vscode.workspace.asRelativePath(uri);
    if (doc?.languageId === "hephbuild") {
      await this.pick(action, uri, `heph: targets in ${rel}`, (token) =>
        this.activity.track(`targets of ${rel}`, { auto: false, token }, (t) =>
          this.documentTargets(this.lsp.requestClient(), doc, t)
        )
      );
    } else {
      await this.pick(action, uri, "heph: targets in package", (token, progress) =>
        this.activity.track(`targets of the package of ${rel}`, { auto: false, token }, (t) =>
          this.packageTargets(this.lsp.requestClient(), uri, t, progress)
        )
      );
    }
  }

  // A lens's call that declared several targets: its list is in hand.
  pickFrom(items: AddrItem[]): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return this.pick("copy", uri, "heph: targets declared by this call", async () => ({
      items,
      empty: "No targets",
    }));
  }

  // The targets some button is about: one opens at once, several are picked
  // from. `uri` is the file the button is in.
  async inspectFrom(items: AddrItem[], uri: vscode.Uri, from: string): Promise<void> {
    if (items.length === 1) {
      const cwd = folderOf(uri);
      if (cwd) {
        await this.inspect(items[0].addr, cwd, from);
      }
      return;
    }
    trackFeature("pick_inspect_target", from);
    await this.pick("inspect", uri, "heph: inspect target", async () => ({ items, empty: "No targets" }));
  }

  private async documentTargets(
    client: LanguageClient,
    doc: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<Listing> {
    const version = doc.version;
    const symbols = await requestDocumentSymbols(client, doc, token);
    return {
      items: addressesFromSymbols(symbols, textOf(doc, version)),
      empty: "No targets: the file declares none, or it does not evaluate",
    };
  }

  private async packageTargets(
    client: LanguageClient,
    uri: vscode.Uri,
    token: vscode.CancellationToken,
    progress: (message: string) => void
  ): Promise<Listing> {
    const workDoneToken = randomUUID();
    let title = "";
    const sub = client.onProgress(WorkDoneProgress.type, workDoneToken, (value) => {
      if (value.kind === "end") {
        return;
      }
      if (value.kind === "begin") {
        title = (value as WorkDoneProgressBegin).title;
      }
      const v = value as WorkDoneProgressBegin | WorkDoneProgressReport;
      const parts = [title, v.message, v.percentage !== undefined ? `${v.percentage}%` : undefined];
      progress(parts.filter(Boolean).join(" · "));
    });
    try {
      const params: PackageTargetsParams = {
        uri: client.code2ProtocolConverter.asUri(uri),
        workDoneToken,
      };
      const answer = PackageTargets.safeParse(await client.sendRequest<unknown>(PACKAGE_TARGETS, params, token));
      if (!answer.success) {
        throw new Error(`${PACKAGE_TARGETS}: unexpected response: ${z.prettifyError(answer.error)}`);
      }
      const result = answer.data;
      const pkg = packageLabel(result.package);
      const titles = result.rows && rowTitles(result.rows);
      return {
        items: result.targets.map((addr) => ({ addr, title: titles?.get(addr) })),
        empty: `No targets in ${pkg}`,
        title: `heph: targets in ${pkg}`,
        titles: !titles && result.targets.length ? this.titles(result.package, uri, token) : undefined,
      };
    } catch (err) {
      if (err instanceof ResponseError && err.code === ErrorCodes.MethodNotFound) {
        throw new Error(
          `This heph does not serve ${PACKAGE_TARGETS}: listing a package's targets needs a newer heph`
        );
      }
      throw err;
    } finally {
      sub.dispose();
    }
  }

  // Decoration: without them the list is one of addresses.
  private async titles(
    pkg: string,
    uri: vscode.Uri,
    token: vscode.CancellationToken
  ): Promise<Map<string, string>> {
    const cwd = folderOf(uri);
    try {
      return cwd ? await packageTitles(pkg, cwd, token) : new Map();
    } catch (err) {
      if (!token.isCancellationRequested) {
        this.output.appendLine(`heph: no docs for the targets of ${packageLabel(pkg)}: ${err instanceof Error ? err.message : err}`);
      }
      return new Map();
    }
  }

  // Shows the picker at once, busy until `load` settles, which may take a
  // while: the server evaluates the package. Closing it cancels the request.
  private pick(
    action: PickAction,
    uri: vscode.Uri | undefined,
    title: string,
    load: Loader
  ): Promise<void> {
    this.view?.dispose();
    const view = new PickerView(createPickerPanel(this.extensionUri, title), {
      title,
      placeholder: "Listing targets…",
      busy: true,
      items: [],
    });
    this.view = view;
    const cts = new vscode.CancellationTokenSource();

    return new Promise<void>((resolve) => {
      view.onDidPick(async ({ addr, inspect }) => {
        view.dispose();
        if (!inspect && action === "copy") {
          await copyAddress(addr);
          return;
        }
        const cwd = folderOf(uri);
        if (cwd) {
          await this.inspect(addr, cwd, inspect ? "picker_button" : "picker");
        }
      });
      view.onDidClose(() => {
        cts.cancel();
        cts.dispose();
        if (this.view === view) {
          this.view = undefined;
        }
        resolve();
      });

      void (async () => {
        try {
          const listing = await load(cts.token, (message) =>
            view.update({ placeholder: message ? `Listing targets… ${message}` : "Listing targets…" })
          );
          let items = listing.items;
          const addTitles = (titles: Map<string, string>) => {
            items = items.map((i) => ({ ...i, title: titles.get(i.addr) ?? i.title }));
          };
          if (listing.titles) {
            let timer: NodeJS.Timeout | undefined;
            const early = await Promise.race([
              listing.titles,
              new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), TITLES_MS))),
            ]);
            clearTimeout(timer);
            if (early) {
              addTitles(early);
            } else {
              void listing.titles.then((late) => {
                if (late.size) {
                  addTitles(late);
                  view.update({ items });
                }
              });
            }
          }
          view.update({
            items,
            placeholder: !items.length
              ? listing.empty
              : action === "inspect"
                ? "Pick a target to inspect"
                : "Pick a target to copy its address",
            ...(listing.title ? { title: listing.title } : {}),
            busy: false,
          });
        } catch (err) {
          if (cts.token.isCancellationRequested) {
            return;
          }
          view.dispose();
          await this.reportFailure("heph: failed to list targets", err);
        }
      })();
    });
  }
}

// A lens on each call that declared targets: one target copies at once,
// several open the picker on that call's list. Paused, each BUILD file gets a
// single lens that lists on demand. Beside each, a lens inspects the same
// targets.
//
// The lenses send their own request, tracked as automatic, rather than read
// `vscode.executeDocumentSymbolProvider`: VS Code caches that per document
// version, and while paused the cached answer is the middleware's `[]`, so
// the lenses would stay empty after a resume until the next edit. heph
// answers the second request from the evaluation and listing it already has.
//
// The server answers `[]` while a document does not evaluate, so the lenses
// come and go as it is edited; `heph.v1.copyAddr.codelens` turns them off.
export class CopyAddressCodeLens implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly lsp: HephLanguageClient,
    private readonly activity: HephActivity
  ) {
    this.disposables = [
      this.changed,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(LENS_SETTING)) {
          this.changed.fire();
        }
      }),
      activity.onDidChangePaused(() => this.changed.fire()),
      // A restarted server may be another heph.
      lsp.onDidStart(() => this.changed.fire()),
    ];
  }

  async provideCodeLenses(
    doc: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    if (!vscode.workspace.getConfiguration().get<boolean>(LENS_SETTING, true)) {
      return [];
    }
    if (this.activity.paused) {
      return [
        new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
          title: "copy target address… (automatic listing paused)",
          command: COMMAND,
          arguments: [doc.uri, LENS],
        }),
      ];
    }
    // Lenses are decoration, requested on every edit: a failure is not
    // repeated as a popup or a log line per keystroke. The command reports it.
    const version = doc.version;
    let symbols: CodeSymbol[] | undefined;
    try {
      const client = this.lsp.requestClient();
      symbols = await this.activity.track(
        `targets of ${vscode.workspace.asRelativePath(doc.uri)}`,
        { auto: true, token },
        (t) => requestDocumentSymbols(client, doc, t)
      );
    } catch {
      return [];
    }
    if (token.isCancellationRequested) {
      return [];
    }
    return lensSpecs(symbols, textOf(doc, version)).flatMap(({ range, items }) => [
      new vscode.CodeLens(
        range,
        items.length === 1
          ? { title: lensTitle(items), command: COPY_COMMAND, arguments: [items[0].addr] }
          : { title: lensTitle(items), command: PICK_COMMAND, arguments: [items] }
      ),
      inspectLens(range, items, doc.uri),
    ]);
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

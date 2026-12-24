import * as vscode from "vscode";
import { randomUUID } from "crypto";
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
import { AddrItem, isInternal, searchAddresses } from "./addrsearch";

// `heph: copy target address`: a searchable list of target addresses, the
// chosen one copied to the clipboard. Everything comes from the language
// server:
//
// - an open BUILD file lists the targets it declares, from
//   `textDocument/documentSymbol` (a target is an `Object` symbol named by its
//   address, alone or under the call that declared several);
// - any other file or folder lists its package's targets, from every
//   provider, including packages with no BUILD file, from
//   `heph/packageTargets`. The server works out the package from the URI,
//   since the workspace folder may be a subdirectory of the repo.

export const COMMAND = "heph.v1.copyTargetAddress";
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

interface PackageTargetsResult {
  // As `heph query --json` prints it: `a/b`, empty at the root.
  package: string;
  // `//pkg:name`, sorted.
  targets: string[];
}

type CodeSymbol = vscode.DocumentSymbol | vscode.SymbolInformation;

// The addresses among a document's symbols: every `Object`, at any depth.
// A single-target call is the `Object` itself, its `detail` the call; a call
// that declared several is a `Function` whose children are the `Object`s.
export function addressesFromSymbols(symbols: CodeSymbol[] | null | undefined): AddrItem[] {
  const out: AddrItem[] = [];
  const walk = (list: CodeSymbol[], parent?: string) => {
    for (const s of list) {
      // Checked first: `vscode.executeDocumentSymbolProvider` returns
      // objects that are both kinds.
      if ("children" in s) {
        if (s.kind === vscode.SymbolKind.Object) {
          out.push({ addr: s.name, call: parent ?? (s.detail || undefined) });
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
export function lensSpecs(symbols: CodeSymbol[] | null | undefined): LensSpec[] {
  const out: LensSpec[] = [];
  for (const s of symbols ?? []) {
    if (!("children" in s)) {
      continue;
    }
    const items = addressesFromSymbols([s]);
    if (items.length) {
      out.push({ range: s.range, items });
    }
  }
  return out;
}

export function lensTitle(items: AddrItem[]): string {
  return items.length === 1 ? `copy ${items[0].addr}` : `copy address (${items.length} targets)`;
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

export function packageLabel(pkg: string): string {
  return pkg.startsWith("//") ? pkg : `//${pkg}`;
}

function isPackageTargetsResult(v: unknown): v is PackageTargetsResult {
  if (typeof v !== "object" || v === null) {
    return false;
  }
  const r = v as Record<string, unknown>;
  return (
    typeof r.package === "string" &&
    Array.isArray(r.targets) &&
    r.targets.every((t) => typeof t === "string")
  );
}

// An en space. The zero-width space before it keeps VS Code from trimming it
// when matching, which would shift the highlights by a character.
export const LABEL_PAD = "\u200b\u2002";

interface AddrPick extends vscode.QuickPickItem, AddrItem {}

// A picker row. VS Code has no colour for a row, but draws descriptions
// dimmed (until the row is focused; hardly at all in light themes), so an
// internal target is all description. A description starts half an em in, so
// the other rows start with `LABEL_PAD`, as wide, to line up. `alwaysShow`
// turns VS Code's own filter off: what is listed is `searchAddresses`'s to
// decide.
export function pickItem({ addr, call }: AddrItem): AddrPick {
  const row = isInternal(addr)
    ? { label: "", description: call ? `${addr}  ${call}` : addr }
    : { label: LABEL_PAD + addr, description: call };
  return { ...row, addr, call, alwaysShow: true };
}

interface Listing {
  items: AddrItem[];
  // The placeholder when `items` is empty.
  empty: string;
  // Replaces the picker's title once known.
  title?: string;
}

type Loader = (
  token: vscode.CancellationToken,
  progress: (message: string) => void
) => Promise<Listing>;

export class CopyTargetAddress {
  constructor(
    private readonly lsp: HephLanguageClient,
    private readonly activity: HephActivity,
    private readonly reportFailure: (message: string, err: unknown) => Promise<void>
  ) {}

  // `uri` is the explorer's (or editor context menu's) resource; from the
  // command palette it is unset and the active editor's document is used.
  async run(uri?: vscode.Uri): Promise<void> {
    uri = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      await vscode.window.showErrorMessage(
        "heph: open a file, or right-click a file or folder in the explorer, to copy a target address."
      );
      return;
    }

    const key = uri.toString();
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    const rel = vscode.workspace.asRelativePath(uri);
    if (doc?.languageId === "hephbuild") {
      await this.pick(`heph: targets in ${rel}`, (token) =>
        this.activity.track(`targets of ${rel}`, { auto: false, token }, (t) =>
          this.documentTargets(this.lsp.requestClient(), doc, t)
        )
      );
    } else {
      await this.pick("heph: targets in package", (token, progress) =>
        this.activity.track(`targets of the package of ${rel}`, { auto: false, token }, (t) =>
          this.packageTargets(this.lsp.requestClient(), uri, t, progress)
        )
      );
    }
  }

  // A lens's call that declared several targets: its list is in hand.
  pickFrom(items: AddrItem[]): Promise<void> {
    return this.pick("heph: targets declared by this call", async () => ({
      items,
      empty: "No targets",
    }));
  }

  private async documentTargets(
    client: LanguageClient,
    doc: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<Listing> {
    return {
      items: addressesFromSymbols(await requestDocumentSymbols(client, doc, token)),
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
      const result = await client.sendRequest<unknown>(PACKAGE_TARGETS, params, token);
      if (!isPackageTargetsResult(result)) {
        throw new Error(`${PACKAGE_TARGETS}: unexpected response: ${JSON.stringify(result)}`);
      }
      const pkg = packageLabel(result.package);
      return {
        items: result.targets.map((addr) => ({ addr })),
        empty: `No targets in ${pkg}`,
        title: `heph: targets in ${pkg}`,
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

  // Shows the picker at once, busy (VS Code's spinner) until `load` settles,
  // which may take a while: the server evaluates the package. Hiding it
  // cancels the request.
  private pick(title: string, load: Loader): Promise<void> {
    const qp = vscode.window.createQuickPick<AddrPick>();
    qp.title = title;
    qp.placeholder = "Listing targets…";
    // Only for VS Code's highlighting of the match.
    qp.matchOnDescription = true;
    // Keeps the order of `items`. Not in the typings, but settable by any
    // extension; without it VS Code moves its own matches first.
    (qp as { sortByLabel?: boolean }).sortByLabel = false;
    qp.busy = true;
    let all: AddrPick[] = [];
    let shown: AddrPick[] = [];
    const refresh = () => {
      shown = searchAddresses(all, qp.value);
      qp.items = shown;
    };
    const cts = new vscode.CancellationTokenSource();

    return new Promise<void>((resolve) => {
      qp.onDidAccept(async () => {
        // Enter can overtake the list for the last keystrokes: a selection
        // the query excludes is from the previous one.
        const selected = qp.selectedItems[0];
        const chosen = shown.find((i) => i.addr === selected?.addr) ?? shown[0];
        if (!chosen) {
          return;
        }
        qp.hide();
        await copyAddress(chosen.addr);
      });
      qp.onDidChangeValue(refresh);
      qp.onDidHide(() => {
        cts.cancel();
        cts.dispose();
        qp.dispose();
        resolve();
      });
      qp.show();

      void (async () => {
        try {
          const listing = await load(cts.token, (message) => {
            qp.placeholder = message ? `Listing targets… ${message}` : "Listing targets…";
          });
          if (cts.token.isCancellationRequested) {
            return;
          }
          all = listing.items.map(pickItem);
          refresh();
          qp.placeholder = listing.items.length
            ? "Pick a target to copy its address"
            : listing.empty;
          if (listing.title) {
            qp.title = listing.title;
          }
          qp.busy = false;
        } catch (err) {
          if (cts.token.isCancellationRequested) {
            return;
          }
          qp.hide();
          await this.reportFailure("heph: failed to list targets", err);
        }
      })();
    });
  }
}

// A lens on each call that declared targets: one target copies at once,
// several open the picker on that call's list. Paused, each BUILD file gets a
// single lens that lists on demand.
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
    return lensSpecs(symbols).map(
      ({ range, items }) =>
        new vscode.CodeLens(
          range,
          items.length === 1
            ? { title: lensTitle(items), command: COPY_COMMAND, arguments: [items[0].addr] }
            : { title: lensTitle(items), command: PICK_COMMAND, arguments: [items] }
        )
    );
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

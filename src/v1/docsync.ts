import * as vscode from "vscode";
import {
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  DidSaveTextDocumentNotification,
  LanguageClient,
} from "vscode-languageclient/node";
import { HephLanguageClient } from "./lsp";

// Sends the workspace's other files (Go, TypeScript, Python, …) to the
// language server, so the action rows it serves for them scan the open
// buffer, not the file on disk: a symbol's button stays on its line while the
// file is edited.
//
// The client's own document sync covers `hephbuild` only, because its
// selector also decides where the server's completion, hover, formatting and
// symbols apply: widened to every file, heph would show up as a formatter and
// symbol provider for every language. So these documents are synced here,
// by hand, with the same notifications and full-text changes the client uses.
// The server stores a non-BUILD document for the scan only and never
// evaluates it.

// The server does not scan a file over 8 MiB (`file_too_large`); it gets no
// copy either.
const MAX_CHARS = 8 * 1024 * 1024;
// Full-text changes are coalesced like the client's own (it waits 200 ms);
// a request about the document flushes the pending one first.
const CHANGE_DELAY_MS = 200;

export function inWorkspace(uri: vscode.Uri): boolean {
  return uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(uri) !== undefined;
}

export class DocumentForwarder implements vscode.Disposable {
  // Documents the server has open, by URI.
  private readonly open = new Set<string>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly lsp: HephLanguageClient) {
    this.disposables = [
      vscode.workspace.onDidOpenTextDocument((d) => this.didOpen(d)),
      vscode.workspace.onDidChangeTextDocument((e) => this.didChange(e.document)),
      vscode.workspace.onDidSaveTextDocument((d) => this.didSave(d)),
      vscode.workspace.onDidCloseTextDocument((d) => this.didClose(d)),
      lsp.onDidStart(() => {
        this.reset();
        for (const d of vscode.workspace.textDocuments) {
          this.didOpen(d);
        }
      }),
      lsp.onDidStop(() => this.reset()),
    ];
  }

  private forwards(doc: vscode.TextDocument): boolean {
    return (
      doc.languageId !== "hephbuild" &&
      inWorkspace(doc.uri) &&
      doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) <= MAX_CHARS
    );
  }

  private client(): LanguageClient | undefined {
    return this.lsp.runningClient();
  }

  private reset(): void {
    for (const t of this.pending.values()) {
      clearTimeout(t);
    }
    this.pending.clear();
    this.open.clear();
  }

  private didOpen(doc: vscode.TextDocument): void {
    const client = this.client();
    const key = doc.uri.toString();
    if (!client || this.open.has(key) || !this.forwards(doc)) {
      return;
    }
    this.open.add(key);
    void client
      .sendNotification(
        DidOpenTextDocumentNotification.type,
        client.code2ProtocolConverter.asOpenTextDocumentParams(doc)
      )
      .catch(() => undefined);
  }

  private didChange(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    if (!this.open.has(key)) {
      // Grew past the cap, or changed language: VS Code reopens it when the
      // language changes, so nothing else to do.
      return;
    }
    const t = this.pending.get(key);
    if (t) {
      clearTimeout(t);
    }
    this.pending.set(
      key,
      setTimeout(() => void this.flush(doc.uri), CHANGE_DELAY_MS)
    );
  }

  // Sends the document's pending change now, if it has one: before a request
  // about it, so the server answers for the buffer the user sees.
  async flush(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const t = this.pending.get(key);
    if (!t) {
      return;
    }
    clearTimeout(t);
    this.pending.delete(key);
    const client = this.client();
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (!client || !doc || !this.open.has(key)) {
      return;
    }
    await client
      .sendNotification(
        DidChangeTextDocumentNotification.type,
        client.code2ProtocolConverter.asChangeTextDocumentParams(doc)
      )
      .catch(() => undefined);
  }

  private didSave(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    if (!this.open.has(key)) {
      return;
    }
    void this.flush(doc.uri).then(() => {
      const client = this.client();
      if (!client) {
        return;
      }
      // The server drops the file's package from its cache on save.
      return client
        .sendNotification(
          DidSaveTextDocumentNotification.type,
          client.code2ProtocolConverter.asSaveTextDocumentParams(doc)
        )
        .catch(() => undefined);
    });
  }

  private didClose(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    const t = this.pending.get(key);
    if (t) {
      clearTimeout(t);
      this.pending.delete(key);
    }
    if (!this.open.delete(key)) {
      return;
    }
    const client = this.client();
    if (!client) {
      return;
    }
    void client
      .sendNotification(
        DidCloseTextDocumentNotification.type,
        client.code2ProtocolConverter.asCloseTextDocumentParams(doc)
      )
      .catch(() => undefined);
  }

  dispose(): void {
    this.reset();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

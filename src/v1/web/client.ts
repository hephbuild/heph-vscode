import * as vscode from "vscode";
import {
  BaseLanguageClient,
  Disposable,
  LanguageClientOptions,
  MessageTransports,
  RAL,
  ReadableStreamMessageReader,
  WriteableStreamMessageWriter,
} from "vscode-languageclient/browser";
import type { Subprocess } from "unkernel";

// A language client whose server is a program in the VM, spoken to over its
// stdin and stdout (web streams), as the desktop client speaks to a child
// process. `spawn` starts the program on each (re)start.
export class VmLanguageClient extends BaseLanguageClient {
  private proc: Subprocess | undefined;

  constructor(
    id: string,
    name: string,
    options: LanguageClientOptions,
    private readonly spawn: () => Promise<Subprocess>,
    private readonly output: vscode.OutputChannel
  ) {
    super(id, name, options);
  }

  protected async createMessageTransports(encoding: string): Promise<MessageTransports> {
    const proc = await this.spawn();
    this.proc = proc;
    void pipeLines(proc.stderr, (line) => this.output.appendLine(line));
    // The client asks for "utf8" (Node's spelling); vscode-jsonrpc's browser
    // build only takes "utf-8".
    const enc: RAL.MessageBufferEncoding = encoding === "ascii" ? "ascii" : "utf-8";
    return {
      reader: new ReadableStreamMessageReader(new Readable(proc.stdout), enc),
      writer: new WriteableStreamMessageWriter(new Writable(proc.stdin), enc),
      detached: false,
    };
  }

  // The server exits on the LSP shutdown/exit handshake; one that does not
  // (or a client that never got that far) is hung up on.
  override async stop(timeout?: number): Promise<void> {
    try {
      await super.stop(timeout);
    } finally {
      const proc = this.proc;
      this.proc = undefined;
      void proc?.close().catch(() => undefined);
    }
  }
}

type Listener<T> = (value: T) => void;

class Listeners<T> {
  private readonly fns = new Set<Listener<T>>();
  add(fn: Listener<T>): Disposable {
    this.fns.add(fn);
    return { dispose: () => this.fns.delete(fn) };
  }
  fire(value: T): void {
    for (const fn of [...this.fns]) {
      fn(value);
    }
  }
}

// A web ReadableStream as vscode-jsonrpc's stream. Reading starts with the
// first data listener, so nothing is read before the reader listens.
class Readable implements RAL.ReadableStream {
  private readonly data = new Listeners<Uint8Array>();
  private readonly closed = new Listeners<void>();
  private readonly errors = new Listeners<unknown>();
  private readonly ended = new Listeners<void>();
  private started = false;

  constructor(private readonly stream: ReadableStream<Uint8Array>) {}

  onData(listener: (data: Uint8Array) => void): Disposable {
    const d = this.data.add(listener);
    if (!this.started) {
      this.started = true;
      void this.pump();
    }
    return d;
  }
  onClose(listener: () => void): Disposable {
    return this.closed.add(listener);
  }
  onError(listener: (error: unknown) => void): Disposable {
    return this.errors.add(listener);
  }
  onEnd(listener: () => void): Disposable {
    return this.ended.add(listener);
  }

  private async pump(): Promise<void> {
    const reader = this.stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        this.data.fire(value);
      }
      this.ended.fire();
    } catch (err) {
      this.errors.fire(err);
    } finally {
      this.closed.fire();
    }
  }
}

// A web WritableStream as vscode-jsonrpc's stream.
class Writable implements RAL.WritableStream {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array | string>;
  private readonly closed = new Listeners<void>();
  private readonly errors = new Listeners<unknown>();
  private readonly ended = new Listeners<void>();
  private readonly encoder = new TextEncoder();

  constructor(stream: WritableStream<Uint8Array | string>) {
    this.writer = stream.getWriter();
    this.writer.closed.then(
      () => this.closed.fire(),
      (err) => {
        this.errors.fire(err);
        this.closed.fire();
      }
    );
  }

  onClose(listener: () => void): Disposable {
    return this.closed.add(listener);
  }
  onError(listener: (error: unknown) => void): Disposable {
    return this.errors.add(listener);
  }
  onEnd(listener: () => void): Disposable {
    return this.ended.add(listener);
  }

  // Only UTF-8 and ASCII ever come as strings, and ASCII is UTF-8.
  write(data: Uint8Array | string): Promise<void> {
    return this.writer.write(typeof data === "string" ? this.encoder.encode(data) : data);
  }

  end(): void {
    void this.writer.close().catch(() => undefined);
    this.ended.fire();
  }
}

// Each line of `stream` (the server's stderr) to `line`, until it ends.
export async function pipeLines(
  stream: ReadableStream<Uint8Array>,
  line: (text: string) => void
): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (const reader = stream.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach((l) => line(l));
    }
  } catch {
    // The session ended: what was read is out.
  }
  if (pending) {
    line(pending);
  }
}

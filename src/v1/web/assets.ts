import * as vscode from "vscode";

// Downloads for the web host: the VM's root file system and heph's
// linux/arm64 release binaries. Both are what the heph playground
// (hephbuild.github.io/playground) runs: its image is unkernel's Alpine with
// everything heph needs (gcompat, the compat shim, patchelf), and heph's
// release assets come through its CORS proxy, since GitHub serves release
// downloads without CORS headers.

const ARTIFACTS_REPO = "hephbuild/heph-artifacts-v1";

const DEFAULT_IMAGE_URL = "https://hephbuild.github.io/playground/rootfs.erofs.gz";
const DEFAULT_ASSET_PROXY = "https://proxy.hephbuild.workers.dev/heph-release?";

export function imageUrl(): string {
  return vscode.workspace.getConfiguration("heph").get<string>("web.imageUrl") || DEFAULT_IMAGE_URL;
}

function assetProxy(): string {
  const configured = vscode.workspace.getConfiguration("heph").get<string>("web.assetProxy");
  return configured ?? DEFAULT_ASSET_PROXY;
}

// The asset's GitHub URL: what heph's self-update downloads, and the key of
// the copy kept in Cache Storage (release tags are immutable).
export function assetUrl(tag: string, name: string): string {
  return `https://github.com/${ARTIFACTS_REPO}/releases/download/${encodeURIComponent(tag)}/${name}`;
}

// The tag of the release GitHub marks as latest (the API answers CORS
// requests itself).
export async function latestTag(): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${ARTIFACTS_REPO}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    const hint = res.status === 403 ? " (rate limited, try again later)" : "";
    throw new Error(`GitHub releases API: HTTP ${res.status}${hint}`);
  }
  const body = (await res.json()) as { tag_name?: unknown };
  if (typeof body.tag_name !== "string") {
    throw new Error("GitHub releases API: no tag_name in the latest release");
  }
  return body.tag_name;
}

export type OnBytes = (done: number, total: number | undefined) => void;

// A release asset, from Cache Storage or through the proxy.
export function fetchAsset(tag: string, name: string, onBytes: OnBytes): Promise<Uint8Array> {
  const url = assetUrl(tag, name);
  return cached(url, () => assetProxy() + url, onBytes);
}

// The root file system image, from Cache Storage or its URL. It is served
// gzipped; a host that sends it with Content-Encoding: gzip has fetch()
// decompress it already, so only a body that still starts with gzip's magic
// number is decompressed here.
export async function fetchImage(onBytes: OnBytes): Promise<Uint8Array> {
  const url = imageUrl();
  const bytes = await cached(url, () => url, onBytes);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return bytes;
  }
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const CACHE_NAME = "heph-vscode-assets-v1";

async function openCache(): Promise<Cache | undefined> {
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    // No Cache Storage (not a secure context, private mode): download every time.
    return undefined;
  }
}

// The proxy drops a stream now and then; a download that stops making
// progress is abandoned and started over.
const STALL_MS = 30_000;
const ATTEMPTS = 4;

async function cached(key: string, source: () => string, onBytes: OnBytes): Promise<Uint8Array> {
  const cache = await openCache();
  const hit = await cache?.match(key);
  if (hit) {
    const bytes = new Uint8Array(await hit.arrayBuffer());
    onBytes(bytes.length, bytes.length);
    return bytes;
  }

  let bytes: Uint8Array | undefined;
  for (let attempt = 1; !bytes; attempt++) {
    try {
      bytes = await download(source(), onBytes);
    } catch (err) {
      if (attempt >= ATTEMPTS) {
        throw new Error(`download ${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
      onBytes(0, undefined);
    }
  }
  try {
    await cache?.put(
      key,
      new Response(bytes as BlobPart, { headers: { "content-length": String(bytes.length) } })
    );
  } catch {
    // Quota exceeded: this start works, the next one downloads again.
  }
  return bytes;
}

async function download(url: string, onBytes: OnBytes): Promise<Uint8Array> {
  const ac = new AbortController();
  let watchdog = setTimeout(() => ac.abort(), STALL_MS);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok || !res.body) {
      const detail = await res.text().then((t) => t.slice(0, 300), () => "");
      throw new Error(`HTTP ${res.status}${detail ? ` - ${detail}` : ""}`);
    }
    const length = Number(res.headers.get("content-length")) || undefined;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let done = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ac.abort(), STALL_MS);
      chunks.push(next.value);
      done += next.value.byteLength;
      onBytes(done, length);
    }
    // Fewer bytes only: a body fetch() decompressed is longer than its length.
    if (length !== undefined && done < length) {
      throw new Error(`truncated: got ${done} of ${length} bytes`);
    }
    const out = new Uint8Array(done);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  } finally {
    clearTimeout(watchdog);
  }
}

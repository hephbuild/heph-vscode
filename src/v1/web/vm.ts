import * as vscode from "vscode";
import { BaseDisk, checkSupport, createKernel, KernelInstance, Subprocess } from "unkernel";
import { fetchAsset, fetchImage, latestTag } from "./assets";
import { WorkspaceFs } from "./workspacefs";

// The Linux VM heph runs in on the web: unkernel (a Linux kernel compiled to
// WebAssembly, running aarch64 programs) booted in the extension host's web
// worker on the heph playground's Alpine image, with each workspace folder
// mounted and heph's linux/arm64 release installed.
//
// heph runs the version the workspace pins, through its own self-update:
// before downloading anything, self-update looks for the pinned binary in
// `~/.heph/versions/<tag>/`, and execs it if it is there. The guest has no
// network, and a binary heph downloaded could not run anyway (heph is a
// glibc build, the image is musl: it needs the compat shim linked in), so
// the extension puts the pinned release there itself, downloaded through
// the playground's CORS proxy and patched. heph decides and execs as it
// does anywhere else. Without a pin, the latest release runs.

const HEPH = "/opt/heph/bin/heph";
// The two glibc symbols gcompat lacks, built into the image by the playground.
const COMPAT_LIB = "/opt/heph/lib/libhephcompat.so";
const HOME = "/root";
const RUN_AS = { user: "root" } as const;
const ENV = { HEPH_DISABLE_TELEMETRY: "1" };

export type Report = (message: string, increment?: number) => void;

export interface Mounted {
  folder: vscode.WorkspaceFolder;
  // Where the folder is in the guest: its files read-only, under an
  // in-memory overlay that takes what heph writes (its `.heph` home), so
  // nothing reaches the editor's files.
  guest: string;
}

export class HephVm {
  private readonly installs = new Map<string, Promise<string>>();
  private bootstrap: Promise<void> | undefined;
  private tmp = 0;

  private constructor(
    private readonly vm: KernelInstance,
    readonly mounts: Mounted[],
    private readonly output: vscode.OutputChannel
  ) {}

  static async boot(
    extensionUri: vscode.Uri,
    mounts: Mounted[],
    output: vscode.OutputChannel,
    report: Report
  ): Promise<HephVm> {
    const support = await checkSupport();
    if (!support.ok) {
      throw new Error(
        `this browser cannot run heph's VM (it needs WebAssembly JSPI): ${support.problems.join("; ")}`
      );
    }

    output.appendLine(`heph: starting the VM (extension host origin ${globalThis.location?.origin})`);
    report("downloading the VM image");
    const [kernel, image] = await Promise.all([
      vscode.workspace.fs.readFile(vscode.Uri.joinPath(extensionUri, "dist", "web", "unkernel.wasm")),
      fetchImage(megabytes((m) => report(`downloading the VM image (${m})`))),
    ]);

    report("booting the VM");
    const distro = new BaseDisk({
      size: image.length,
      identity: `heph-playground-rootfs:${image.length}`,
      read: (off, len) => image.subarray(off, off + len),
    });
    const vm = await createKernel({
      kernel,
      distro,
      log: (line: string) => output.appendLine(`[vm] ${line}`),
    });

    try {
      for (const m of mounts) {
        const src = `/mnt/src/${m.guest.split("/").pop()}`;
        await vm.mount(src, new WorkspaceFs(m.folder.uri), { readOnly: true });
        const layer = `/mnt/layer/${m.guest.split("/").pop()}`;
        await sh(vm, [
          `mkdir -p ${layer} ${m.guest}`,
          `mount -t tmpfs tmpfs ${layer}`,
          `mkdir ${layer}/upper ${layer}/work`,
          `mount -t overlay overlay -o lowerdir=${src},upperdir=${layer}/upper,workdir=${layer}/work ${m.guest}`,
        ]);
      }
      return new HephVm(vm, mounts, output);
    } catch (err) {
      vm.stop();
      throw err;
    }
  }

  // Ready to run heph in the workspace rooted at `root` (where its config
  // is): its pinned release installed where self-update looks for it, and a
  // heph on the path to start from. Cheap once done.
  async prepare(root: vscode.Uri, report: Report): Promise<void> {
    const pin = await readPin(root);
    let pinned: string | undefined;
    if (pin && isExact(pin.version)) {
      pinned = await this.install(pin.version, pin.flavour, report);
    } else if (pin) {
      this.output.appendLine(
        `heph: ${root.toString()} pins \`${pin.version}\`, not an exact version: heph ignores it, the latest release runs`
      );
    }
    // The first heph started from: the pinned one, which then has nothing to
    // switch to, or the latest release. A later pin (an edited config, another
    // folder) has its own binary installed above; this one execs into it.
    this.bootstrap ??= (async () => {
      const first = pinned ?? (await this.install(await latestTag(), "", report));
      await sh(this.vm, [`mkdir -p ${dirname(HEPH)}`, `ln -sf '${first}' ${HEPH}`]);
    })().catch((err) => {
      this.bootstrap = undefined;
      throw err;
    });
    await this.bootstrap;
  }

  // Installs a release of heph where self-update caches it, once; resolves
  // with its path in the guest.
  private install(tag: string, flavour: string, report: Report): Promise<string> {
    const name = flavour ? `heph_${flavour}_linux_arm64` : "heph_linux_arm64";
    const dest = `${HOME}/.heph/versions/${tag}/${name}`;
    let done = this.installs.get(dest);
    if (!done) {
      done = (async () => {
        const bytes = await fetchAsset(
          tag,
          name,
          megabytes((m) => report(`downloading heph ${tag} (${m})`))
        );
        report(`installing heph ${tag}`);
        await this.writeFile(dest, bytes);
        await sh(this.vm, [`chmod 755 '${dest}'`, `patchelf --add-needed ${COMPAT_LIB} '${dest}'`]);
        this.output.appendLine(`heph: installed ${tag} at ${dest}`);
        return dest;
      })();
      this.installs.set(dest, done);
      done.catch(() => this.installs.delete(dest));
    }
    return done;
  }

  // Copies bytes to `path` in the guest, through a throwaway mount.
  private async writeFile(path: string, content: Uint8Array): Promise<void> {
    const dir = `/mnt/in-${++this.tmp}`;
    const mount = await this.vm.mount(dir, { f: content }, { readOnly: true });
    try {
      await sh(this.vm, [`mkdir -p '${dirname(path)}'`, `cp ${dir}/f '${path}'`]);
    } finally {
      await mount.unmount().catch(() => undefined);
    }
  }

  async exec(
    args: string[],
    cwd: string,
    timeoutMs: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const r = await this.vm.exec(HEPH, args, { ...RUN_AS, cwd, env: ENV, signal });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, timedOut: false };
    } catch (err) {
      if (signal.aborted) {
        return { stdout: "", stderr: "", exitCode: null, timedOut: true };
      }
      throw err;
    }
  }

  spawn(args: string[], cwd: string): Promise<Subprocess> {
    return this.vm.spawn(HEPH, args, { ...RUN_AS, cwd, env: ENV, pty: false });
  }

  stop(): void {
    this.vm.stop();
  }
}

// Each folder at /workspace/<its name>, made unique and safe for a shell.
export function mountPoints(folders: readonly vscode.WorkspaceFolder[]): Mounted[] {
  const used = new Set<string>();
  return folders.map((folder) => {
    const base = folder.name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_") || "folder";
    let name = base;
    for (let i = 2; used.has(name); i++) {
      name = `${base}-${i}`;
    }
    used.add(name);
    return { folder, guest: `/workspace/${name}` };
  });
}

interface Pin {
  version: string;
  flavour: string;
}

// The `version` and `versionFlavour` keys of the workspace's base config,
// the file heph reads its pin from (profiles come from HEPH_PROFILES, which
// the extension does not set). Plain top-level scalars: a pin is one line.
async function readPin(root: vscode.Uri): Promise<Pin | undefined> {
  for (const name of [".hephconfig", ".hephconfig2"]) {
    let text: string;
    try {
      text = new TextDecoder().decode(
        await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, name))
      );
    } catch {
      continue;
    }
    const version = topLevelScalar(text, "version");
    return version ? { version, flavour: topLevelScalar(text, "versionFlavour") ?? "" } : undefined;
  }
  return undefined;
}

export function topLevelScalar(yaml: string, key: string): string | undefined {
  const re = new RegExp(`^${key}[ \\t]*:[ \\t]*(.*)$`, "m");
  const raw = re.exec(yaml)?.[1]?.trim();
  if (!raw) {
    return undefined;
  }
  const quoted = /^(["'])(.*)\1/.exec(raw);
  const value = quoted ? quoted[2] : raw.replace(/\s+#.*$/, "").trim();
  return value || undefined;
}

// heph acts on exact versions only; a constraint (`>=1.2, <2`) is ignored
// with a warning, as is anything it cannot parse.
export function isExact(version: string): boolean {
  return /^v?\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(version.trim());
}

function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

// Byte progress as "12 / 78 MB", throttled to whole megabytes.
function megabytes(report: (text: string) => void): (done: number, total?: number) => void {
  let last = -1;
  return (done, total) => {
    const mb = Math.floor(done / 1e6);
    if (mb === last) {
      return;
    }
    last = mb;
    report(total ? `${mb} / ${Math.round(total / 1e6)} MB` : `${mb} MB`);
  };
}

async function sh(vm: KernelInstance, commands: string[]): Promise<string> {
  const command = commands.join(" && ");
  const { stdout, stderr, exitCode } = await vm.exec("sh", ["-c", command], { ...RUN_AS, cwd: "/" });
  if (exitCode !== 0) {
    throw new Error(
      `\`${command}\` exited ${exitCode ?? "on a signal"}: ${`${stdout}${stderr}`.slice(-2000)}`
    );
  }
  return stdout;
}

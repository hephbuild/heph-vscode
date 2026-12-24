import * as vscode from "vscode";
import { randomUUID } from "crypto";
import fs = require("fs");
import os = require("os");
import path = require("path");

// Anonymous, opt-out usage telemetry: how many installations and users the
// extension has, and which of its features they use. The user-facing account
// is README.md's "Telemetry"; keep it true when adding an event or property.
//
// Follows the heph CLI's rules (docs/TELEMETRY.md in the heph repo), whose
// PostHog project, install ID and kill switch it shares: every event is
// personless and carries names this extension chooses, never target
// addresses, titles, paths, setting values or error text.
//
// Best effort: nothing here throws, or makes a command wait.

// Public, write-only project key, the one the heph CLI ships.
const API_KEY = "phc_zsqncVWq9QKVCNfhT4cD8oDNBF9FWbLjGjpxBzPzDHkC";
const HOST = "https://eu.i.posthog.com";

const SETTING = "heph.telemetry.enabled";
const DISABLE_ENV = "HEPH_DISABLE_TELEMETRY";
// A local sink for tests, loopback only, as in the CLI.
const ENDPOINT_ENV = "HEPH_TELEMETRY_ENDPOINT";

const INSTALLATION_KEY = "heph.telemetry.installationId";

const FLUSH_MS = 10_000;
const FLUSH_AT = 20;
// Kept while PostHog cannot be reached; the oldest go first.
const MAX_QUEUED = 200;
const REQUEST_TIMEOUT_MS = 10_000;
// VS Code gives `deactivate` about 5 s.
const SHUTDOWN_MS = 3_000;

// The CLI's names for the same things, so breakdowns cover both.
const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "Mac OS", win32: "Windows", linux: "Linux" };
const ARCH_NAMES: Partial<Record<NodeJS.Architecture, string>> = { x64: "x86_64", arm64: "aarch64" };

export type Props = Record<string, string | number | boolean>;

interface QueuedEvent {
  event: string;
  uuid: string;
  distinct_id: string;
  timestamp: string;
  properties: Props;
}

export interface Switches {
  // `heph.telemetry.enabled`.
  setting: boolean;
  // VS Code's own `telemetry.telemetryLevel`.
  editor: boolean;
  env: NodeJS.ProcessEnv;
  // The contents of the workspace's heph configs.
  configs: string[];
}

// On only while every switch is on.
export function isEnabled(s: Switches): boolean {
  return s.setting && s.editor && s.env[DISABLE_ENV] === undefined && !s.configs.some(configOptsOut);
}

// Whether a `.hephconfig` says `telemetry: { enabled: false }`, in block or
// flow style. Read here rather than asked of heph, which only newer versions
// can answer. Profiles are not looked at.
export function configOptsOut(text: string): boolean {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^telemetry\s*:/.test(l));
  if (at < 0) {
    return false;
  }
  const block = [lines[at].replace(/^telemetry\s*:/, "")];
  for (const line of lines.slice(at + 1)) {
    // The next top-level key.
    if (/^[^\s#}]/.test(line)) {
      break;
    }
    block.push(line);
  }
  return block.some((l) => /(^|[\s{,])enabled\s*:\s*false\b/i.test(l.replace(/(^|\s)#.*$/, "")));
}

// Where events go; `undefined` when the override is not a loopback URL: who
// set it did not want them at PostHog.
export function endpoint(override: string | undefined): string | undefined {
  if (override === undefined) {
    return HOST;
  }
  try {
    const u = new URL(override);
    const loopback = /^(localhost|127(\.\d+){3}|\[::1\])$/.test(u.hostname);
    return loopback && /^https?:$/.test(u.protocol) ? override.replace(/\/+$/, "") : undefined;
  } catch {
    return undefined;
  }
}

// The heph CLI's anonymous install ID (`~/.config/heph/telemetry-id`), a
// random UUID, minted when there is none: a user is one ID in both, and
// across the editors on the machine.
export function userId(env: NodeJS.ProcessEnv, home: string): string {
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "heph");
  const file = path.join(dir, "telemetry-id");
  const read = () => {
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  };
  const existing = read();
  if (existing) {
    return existing;
  }
  const id = randomUUID();
  fs.mkdirSync(dir, { recursive: true });
  try {
    // Exclusive: another window, or heph, may be minting it too.
    fs.writeFileSync(file, id, { flag: "wx" });
  } catch {
    const theirs = read();
    if (theirs) {
      return theirs;
    }
    fs.writeFileSync(file, id);
  }
  return id;
}

// The base configs of the workspace. A folder may be a subdirectory of the
// heph root, so its parents count.
function workspaceConfigs(): string[] {
  const out = new Map<string, string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") {
      continue;
    }
    for (let dir = folder.uri.fsPath; ; dir = path.dirname(dir)) {
      for (const name of [".hephconfig", ".hephconfig2"]) {
        const file = path.join(dir, name);
        try {
          out.set(file, fs.readFileSync(file, "utf8"));
        } catch {
          // Not there.
        }
      }
      if (path.dirname(dir) === dir) {
        break;
      }
    }
  }
  return [...out.values()];
}

// `1.2.3`, whole and in parts, as the CLI reports its own.
export function versionProps(version: string): Props {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return {
    version,
    ...(m ? { version_major: Number(m[1]), version_minor: Number(m[2]), version_patch: Number(m[3]) } : {}),
  };
}

class Telemetry {
  private queue: QueuedEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  private sending: Promise<void> | undefined;
  private stopped = false;
  private readonly seen = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly host: string,
    private readonly mode: string
  ) {}

  private enabled(): boolean {
    return isEnabled({
      setting: vscode.workspace.getConfiguration().get<boolean>(SETTING, true),
      editor: vscode.env.isTelemetryEnabled,
      env: process.env,
      configs: workspaceConfigs(),
    });
  }

  once(feature: string, props: Props): void {
    if (!this.seen.has(feature)) {
      this.seen.add(feature);
      this.capture("vscode_feature_used", props);
    }
  }

  capture(event: string, props: Props = {}): void {
    try {
      if (!this.enabled()) {
        this.queue = [];
        return;
      }
      // Minted only while telemetry is on: opted out, nothing is stored.
      if (!this.context.globalState.get<string>(INSTALLATION_KEY)) {
        void this.context.globalState.update(INSTALLATION_KEY, randomUUID());
        this.push("vscode_installed", {});
      }
      this.push(event, props);
      if (this.queue.length >= FLUSH_AT) {
        void this.flush();
      } else {
        this.schedule();
      }
    } catch {
      // Best effort.
    }
  }

  private push(event: string, props: Props): void {
    this.queue.push({
      event,
      uuid: randomUUID(),
      distinct_id: userId(process.env, os.homedir()),
      timestamp: new Date().toISOString(),
      properties: { ...this.common(), ...props },
    });
    this.queue = this.queue.slice(-MAX_QUEUED);
  }

  private common(): Props {
    const ext = this.context.extension;
    return {
      $process_person_profile: false,
      $geoip_disable: true,
      $lib: "heph-vscode",
      $os: OS_NAMES[process.platform] ?? process.platform,
      arch: ARCH_NAMES[process.arch] ?? process.arch,
      // The extension's; heph's own is on the CLI's events.
      ...versionProps(String(ext.packageJSON.version)),
      // Stable or nightly.
      extension: ext.id,
      installation_id: this.context.globalState.get<string>(INSTALLATION_KEY, ""),
      mode: this.mode,
      editor: vscode.env.appName,
      editor_version: vscode.version,
      // The kind of remote (`ssh-remote`, `wsl`), never its host.
      remote: vscode.env.remoteName?.split("+")[0] ?? "none",
    };
  }

  private schedule(): void {
    if (!this.stopped) {
      this.timer ??= setTimeout(() => void this.flush(), FLUSH_MS);
    }
  }

  private flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sending ??= this.send().finally(() => {
      this.sending = undefined;
      if (this.queue.length) {
        this.schedule();
      }
    });
    return this.sending;
  }

  // Never rejects.
  private async send(): Promise<void> {
    const batch = this.queue;
    this.queue = [];
    // Asked again: turned off since, what was queued is dropped, not sent.
    if (!batch.length || !this.enabled()) {
      return;
    }
    let retry: boolean;
    try {
      const res = await fetch(`${this.host}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: API_KEY, batch }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      retry = res.status === 429 || res.status >= 500;
    } catch {
      retry = true;
    }
    if (retry) {
      // Each event's uuid makes a second delivery harmless.
      this.queue = [...batch, ...this.queue].slice(-MAX_QUEUED);
    }
  }

  // Sends what is left, one try.
  async stop(): Promise<void> {
    this.stopped = true;
    await this.sending;
    await this.flush();
  }
}

let telemetry: Telemetry | undefined;

// Runs from source (F5, the test suite) report nothing, unless to a local
// sink.
export function startTelemetry(context: vscode.ExtensionContext, mode: string): void {
  const override = process.env[ENDPOINT_ENV];
  const host = endpoint(override);
  if (!host || (override === undefined && context.extensionMode !== vscode.ExtensionMode.Production)) {
    return;
  }
  telemetry = new Telemetry(context, host, mode);
  telemetry.capture("vscode_activated");
}

export async function stopTelemetry(): Promise<void> {
  const t = telemetry;
  telemetry = undefined;
  if (t) {
    await Promise.race([t.stop(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_MS))]);
  }
}

// Something the user did: a click, a command. `source` is where from.
export function trackFeature(feature: string, source: string, props: Props = {}): void {
  telemetry?.capture("vscode_feature_used", { ...props, feature, source });
}

// Something the editor asks for by itself or many times over (completion,
// formatting on save): only the first use in a window counts.
export function trackFeatureOnce(feature: string): void {
  telemetry?.once(feature, { feature, source: "editor" });
}

// Where a command came from, by what VS Code passes it: a menu gives the
// resource, the palette and keybindings nothing.
export function menuOrCommand(resource: unknown, menu: string): string {
  return resource instanceof vscode.Uri ? menu : "command";
}

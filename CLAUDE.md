# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

VS Code extension for the [heph](https://github.com/hephbuild/heph) build system. Activates on workspaces containing a `.hephconfig` file. Provides syntax highlighting for `BUILD` files plus heph integration, all backed by shelling out to the `heph` CLI binary.

The extension has two modes, selected by the `heph.mode` setting (`v1` default, change requires a window reload):

- **v0** (`src/v0/`) — for current heph: formatting, code lenses, task running, debug launching, via `heph query`/`heph fmt`.
- **v1** (`src/v1/`) — for next-gen heph: a language client for the LSP served by `heph tool build-lsp`, and `.hephconfig` completion/validation from `heph tool config-schema`.

Each mode has its own binary setting so both heph generations can coexist: `heph.bin` (v0) and `heph.bin1` (v1). Both default to `heph` on PATH.

In VS Code for the Web (vscode.dev, github.dev; the `browser` entry) only v1 runs, with heph in a Linux VM compiled to WebAssembly ([unkernel](https://github.com/pithings/unkernel)) instead of a local binary: see "Web" below.

## Commands

- `npm ci` — install deps. A SessionStart hook in `.claude/settings.json` runs it automatically when `node_modules` is missing or older than `package-lock.json` (e.g. fresh git worktrees).
- `npm run check-types` — `tsc --noEmit` for the desktop build (`tsconfig.json`), then for the web build (`tsconfig.web.json`: web worker globals, no Node types; `src/extension.web.ts`, `src/v1/web/` and `src/test/web/` are only in that one, the shared v1 modules in both)
- `npm run lint` — eslint (flat config, `eslint.config.mjs`) over `src`. The existing code produces ~100 warnings; only errors matter.
- `npm run compile` — `tsc` to `out/` (used by the tests)
- `npm run bundle` — vite build to `dist/extension.js` (the `main` entry; `vscode-languageclient` and its deps stay external and ship in `node_modules`, see `vite.config.mjs`), then the web build to `dist/web/extension.js` (the `browser` entry, everything but `vscode` bundled) and `dist/web/unkernel.wasm` (see `vite.web.config.mjs`). The desktop build empties `dist/`, so it goes first.
- `npm run watch` / `npm run watch-web` — the desktop / web vite build in watch/development mode
- `npm test` — compiles, bundles and lints (`pretest`), then runs `out/test/runTest.js`, which downloads VS Code into `.vscode-test/`, installs `redhat.vscode-yaml` there, creates a temp workspace (`.hephconfig`, `ci.hephconfig`, `heph.bin1` → a fake `heph` shell script that only answers `tool config-schema`) and runs the mocha suite (`src/test/suite/*.test.ts`) in an Electron host opened on it. `HEPH_TEST_BIN=/path/to/heph1 node out/test/runTest.js` runs the suite against a real heph1 instead (after `npm run compile`). Requires `@vscode/test-electron` ≥ 3.1 (VS Code ≥ 1.110 renamed the macOS executable from `Electron` to `Code`). The fake heph fails `tool build-lsp`, so LSP startup errors in the test output are expected.
- `npm run test-web` — `src/test/web/runTest.mjs`: bundles the web build and the web suite (`src/test/web/*.ts`, vite `--mode test` to `dist/web-test/`), writes a temp workspace (a `.hephconfig` pinning `HEPH_TEST_PIN`, a profile, BUILD files) and runs the suite in VS Code for the Web in Playwright's Chromium (`@vscode/test-web`, VS Code under `.vscode-test-web/`, `redhat.vscode-yaml` installed) against a real heph in the VM. Needs the network: the VM image, heph's release (about 80 MB) through a CORS proxy the script serves on localhost (`heph.web.assetProxy` in the workspace settings), the YAML extension. `HEPH_TEST_HEADED=1` shows the browser, `HEPH_TEST_VERBOSE=1` prints the server log. In development and test runs the "heph Language Server" output channel also goes to the console, which the test prints.
- `npx --yes @vscode/vsce package` — build a `.vsix`

devenv wraps these as `build` / `watch` / `lint` / `package` scripts (see `devenv.nix`); Node 24 is pinned there (`.nvmrc` mirrors it).

To run the extension live: open in VS Code, press F5 (Extension Development Host). In dev mode the v0 logger auto-shows its output channel.

## Architecture

`src/extension.ts` reads `heph.mode`, sets the `heph.mode` context key (used by `when` clauses in `package.json` menus), prompts for a reload when the mode changes, and dispatches to `src/v0/extension.ts` or `src/v1/extension.ts`. `src/extension.web.ts` (the `browser` entry) always activates v1, with the web host.

### v1

v1 runs heph through a `HephHost` (`src/v1/host.ts`), given to `activate` by the entry point: `exec` (run heph in a directory, never rejects), `createLanguageClient` (a client for `heph tool build-lsp`), `supports(uri)` (whether heph can run for that file) and `describe()` (for messages). `src/v1/node.ts` `NodeHost` is the desktop one: `bin()` spawned on this machine. `src/v1/web/` is the web one. Shared v1 modules import `vscode-languageclient` (its common API: `BaseLanguageClient`, never the Node or browser `LanguageClient`) and no Node builtins (`globalThis.crypto`, not `crypto`; URIs, not `path`), since they are in both builds.

`src/v1/bin.ts` `bin()` resolves the desktop v1 binary (`heph.bin1` or `heph` on PATH); every desktop v1 spawn goes through it.

`src/v1/lsp.ts` `HephLanguageClient` wraps the host's language client, which runs `tool build-lsp` over stdio for `hephbuild` documents. Automatic crash restarts are disabled on purpose; `heph.v1.lsp.restart` is the only retry. Failures are logged to the "heph Language Server" output channel.

`src/v1/copyaddr.ts` `CopyTargetAddress` (`heph.v1.copyTargetAddress`: palette, explorer and BUILD editor context menus) lists target addresses in a QuickPick, busy while the server answers, and copies the chosen one. An open BUILD file lists its own targets from `textDocument/documentSymbol` (`Object` symbols, alone or under the declaring call's `Function`); any other file or folder lists its package's targets from the custom `heph/packageTargets` request (`{ uri, workDoneToken? }` → `{ package, targets }`, progress as `$/progress`, errors as error responses; the server resolves the package from the URI). Requests go through `HephLanguageClient.requestClient()`. `CopyAddressCodeLens` puts a lens on each top-level symbol holding addresses (one copies at once via `heph.v1.copyAddress`, several open the picker via `heph.v1.pickAddress`, both internal), gated on `heph.v1.copyAddr.codelens`. It sends its own `documentSymbol` request (tracked as automatic) instead of reading `vscode.executeDocumentSymbolProvider`: VS Code caches symbols per document version, and the middleware's `[]` while paused would keep the lenses empty after a resume until the next edit (the outline does have that limitation).

`src/v1/activity.ts` `HephActivity` is the status bar item (v0's look: right side, priority 999, `$(heph-logo) heph`, spinning while requests are in flight; the tooltip lists them) and the pause switch (`heph.v1.autoFetch.toggle`, a click on the item, persisted in `workspaceState`). Automatic requests, i.e. every `textDocument/documentSymbol` VS Code sends through the client (outline, breadcrumbs, sticky scroll, the lenses), go through the `provideDocumentSymbols` middleware in `lsp.ts`: tracked, and answered `[]` without a request while paused (in-flight ones are cancelled). Explicit requests (the command's picker) call `client.sendRequest` directly with `activity.track(…, { auto: false })` and are never paused. Paused, the lens provider shows one on-demand lens per BUILD file.

`src/v1/configschema.ts` `ConfigSchemaProvider` gives `.hephconfig`, `.hephconfig2` and profiles (`*.hephconfig`, all contributed as `yaml`) a JSON Schema through the Red Hat YAML extension's `registerContributor` API (scheme `heph-config-schema`); without that extension it offers to install it and does nothing else. The schema is the stdout of `heph tool config-schema` (through the host), run in the config file's directory (a pinned workspace re-executes into its pinned heph, so the schema matches the parser) with a timeout, and used only on exit 0 with a JSON `$schema` key; otherwise an empty schema, logged, no retry. Results are cached per directory; a saved config or a changed `heph.bin1` re-runs the command, and only a different output bumps the generation in the schema URI so yaml-language-server, which caches by URI, refetches. The contract for consumers of the command is `docs/CONFIG_SCHEMA.md` in the heph (rheph) repo.

### Web

`src/v1/web/` runs heph in VS Code for the Web, where an extension cannot spawn processes, following the heph playground (`website/src/components/playground/vm.ts` in hephbuild.github.io). `vm.ts` `HephVm` boots unkernel (a Linux kernel compiled to wasm, running aarch64 programs; JSPI needed) inline in the extension host's web worker, on the playground's Alpine image (`heph.web.imageUrl`, default `hephbuild.github.io/playground/rootfs.erofs.gz`: gcompat, a compat shim for the two glibc symbols gcompat lacks, patchelf), with the kernel from `dist/web/unkernel.wasm`. Each workspace folder (fixed at activation) is mounted read-only over 9p (`workspacefs.ts`, `vscode.workspace.fs` behind it) under a tmpfs overlay at `/workspace/<name>`: heph writes its home (`.heph`, only configurable as `homeDir` in the config) and nothing reaches the editor's files. `host.ts` `WebHost` boots it at the first need (a notification shows downloads and the boot), maps URIs to and from the guest's `file:///workspace/<name>/…` through the client's `uriConverters`, and `client.ts` `VmLanguageClient` (a `BaseLanguageClient`) speaks LSP over the guest program's stdin/stdout web streams.

heph runs the version the workspace pins, through its own self-update; never set `HEPH_NO_SELF_UPDATE` (the image's `/usr/local/bin/heph` wrapper does: `vm.ts` runs `/opt/heph/bin/heph`). Self-update looks for the pinned binary in `~/.heph/versions/<tag>/heph[_<flavour>]_linux_arm64` before it downloads, and execs it. The guest has no network, and heph's glibc binary needs the shim linked in, so `prepare()` reads `version`/`versionFlavour` from the root's `.hephconfig`/`.hephconfig2`, downloads that release, patches it (`patchelf --add-needed`) and puts it there; `/opt/heph/bin/heph` links to the first one installed (the pin, else the latest release). Release assets come through a CORS proxy (`heph.web.assetProxy`, default the playground's `proxy.hephbuild.workers.dev`, which admits only the origins on its allowlist: the extension host's origin is `https://v--<hash>.vscode-cdn.net` on vscode.dev, `http://v--<hash>.localhost:3000` under test-web) and are kept in Cache Storage, as is the image. Built-in plugins only: a `path:`/`url:` plugin is not installed in the VM.

### v0

`src/v0/extension.ts` `activate()` is the wiring hub — it constructs every provider, registers all commands, and connects them.

**The heph CLI is the source of truth.** `src/v0/command.ts` is the only v0 module that spawns the binary (`bin()` = `heph.bin` setting or `heph` on PATH). All build state comes from `heph query --json=...` (returns `QueryTarget[]`), `heph fmt -` (stdin formatting), and `heph query root`. There is no parsing of BUILD files in the extension itself — queries do the work. When adding a feature that needs build data, add a query function in `command.ts` rather than reading files.

**Invalidation is event-driven and centralized.** `v0/extension.ts` owns an `invalidateEmitter`. The `heph.refreshState` command and the `BUILD`-file `FileSystemWatcher`s (gated on the `buildfiles.watcher.enabled` setting) fire it. Providers subscribe and drop their caches/promises on invalidation, then re-fire their own `onDidChange` to make VS Code re-pull. The chain is: invalidate → `FileRunProvider` re-runs its query → its `onDidChange` → `EditorExt` and `TasksProvider` and code lens refresh.

**Caching pattern.** Providers memoize the in-flight query Promise (not just the result) so concurrent callers share one CLI invocation; invalidation nulls the promise. `BuildCodelensProvider` additionally uses an `LRUCache` keyed by package. `command.ts` `query()` can throw `"Error: deleted"` — `BuildCodelensProvider` treats this as a retry signal, not an error.

**`InFlight`** (`src/v0/inflight.ts`) is a shared counter wrapping query promises (`inFlight.watch(promise)`); `StatusBar` shows a spinner whenever count > 0.

Providers (each registered in `v0/extension.ts`):

- `FileRunProvider` — queries targets carrying `vscode-task` / `vscode-launch` annotations, matches them to files (annotation `.file`, absolute or package-relative). The base data source for editor run configs.
- `EditorExt` — tracks the active editor, turns the active file's matching annotations into run/launch actions, and sets the `heph.hasRunConfigs` context key (drives the editor-title run button + command palette visibility).
- `TasksProvider` — VS Code `TaskProvider` for type `heph`; `query :` lists all targets as tasks. `getTask(addr)` builds a `ProcessExecution` of `heph run <addr> [--force]`.
- `BuildCodelensProvider` — "copy addr" lenses on `BUILD` files. Resolves the package from the file path relative to `query root`, queries `//<pkg>:* || gen_source(...)`, and places lenses at target source positions. Honors `copyAddr.showAll` for private targets.
- `HephBuildDocumentFormatting` — formats `hephbuild` documents via `heph fmt -`.

### Settings ↔ Commands ↔ package.json

`src/v0/consts.ts` defines `Settings` (typed wrappers over `vscode.workspace.getConfiguration("heph")`) and `Commands` (id constants); v1 and `src/extension.ts` read their settings (`mode`, `bin1`, `web.*`) and register commands (`heph.v1.*`) inline. **These string keys must stay in sync with `package.json` `contributes`** (configuration properties, command ids, `taskDefinitions`, menu `when` clauses). The `TargetTaskDefinition` interface in `v0/taskprovider.ts` likewise mirrors the `heph` `taskDefinitions` entry. Changing one requires changing the other.

## Conventions

- TypeScript strict mode; CommonJS; target ES2020. Use `import path = require("path")` style for node builtins (matches existing code).
- In v0, use the `logger` (`src/v0/logger.ts` / `LoggingService.ts`) instead of `console.log` for anything kept; surface errors to users with `vscode.window.showErrorMessage`, guarding repeated errors with a `didShowPromiseError`-style flag. In v1, log to the LSP output channel and offer a "Show Log" action on errors.
- `syntaxes/` holds the TextMate grammar (`hephbuild.tmLanguage.json`) and language config; `icons/` holds the file/logo icons referenced from `package.json`.

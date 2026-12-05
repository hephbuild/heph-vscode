# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

VS Code extension for the [heph](https://github.com/hephbuild/heph) build system. Activates on workspaces containing a `.hephconfig` file. Provides syntax highlighting for `BUILD` files plus heph integration, all backed by shelling out to the `heph` CLI binary.

The extension has two modes, selected by the `heph.mode` setting (`v1` default, change requires a window reload):

- **v0** (`src/v0/`) — for current heph: formatting, code lenses, task running, debug launching, via `heph query`/`heph fmt`.
- **v1** (`src/v1/`) — for next-gen heph: a language client for the LSP served by `heph tool build-lsp`, and `.hephconfig` completion/validation from `heph tool config-schema`.

Each mode has its own binary setting so both heph generations can coexist: `heph.bin` (v0) and `heph.bin1` (v1). Both default to `heph` on PATH.

## Commands

- `npm ci` — install deps. A SessionStart hook in `.claude/settings.json` runs it automatically when `node_modules` is missing or older than `package-lock.json` (e.g. fresh git worktrees).
- `npm run check-types` — `tsc --noEmit`
- `npm run lint` — eslint (flat config, `eslint.config.mjs`) over `src`. The existing code produces ~100 warnings; only errors matter.
- `npm run compile` — `tsc` to `out/` (used by the tests)
- `npm run bundle` — vite build to `dist/extension.js` (the `main` entry; `vscode-languageclient` and its deps stay external and ship in `node_modules`, see `vite.config.mjs`)
- `npm run watch` — vite build in watch/development mode
- `npm test` — compiles, bundles and lints (`pretest`), then runs `out/test/runTest.js`, which downloads VS Code into `.vscode-test/`, installs `redhat.vscode-yaml` there, creates a temp workspace (`.hephconfig`, `ci.hephconfig`, `heph.bin1` → a fake `heph` shell script that answers `tool config-schema`, `inspect file --json` with the rows in `fake-targets.json` (O19 shape, argv[0] the fake itself) for `pay/pay_test.go`, and `run` by logging its argv to `runs.log` in the workspace, exiting 3 when an argument says `FAIL`) and runs the mocha suite (`src/test/suite/*.test.ts`) in an Electron host opened on it. `HEPH_TEST_BIN=/path/to/heph1 node out/test/runTest.js` runs the suite against a real heph1 instead (after `npm run compile`); its workspace adds `app/BUILD` for the LSP tests and `act/BUILD` + `act/x.sh` (a file row and a `Run test` family bound per `t_<name>()`, O19 syntax) for the lens tests, which skip on a heph whose LSP serves no `heph.run` lenses. CI builds darwin/arm64 binaries per heph PR (`gh run download <run> --repo hephbuild/heph -n heph_darwin_arm64`). Requires `@vscode/test-electron` ≥ 3.1 (VS Code ≥ 1.110 renamed the macOS executable from `Electron` to `Code`). The fake heph fails `tool build-lsp`, so LSP startup errors in the test output are expected, there are no lenses, and rows come from the `inspect file` fallback.
- `npx --yes @vscode/vsce package` — build a `.vsix`

devenv wraps these as `build` / `watch` / `lint` / `package` scripts (see `devenv.nix`); Node 24 is pinned there (`.nvmrc` mirrors it).

To run the extension live: open in VS Code, press F5 (Extension Development Host). In dev mode the v0 logger auto-shows its output channel.

## Architecture

`src/extension.ts` reads `heph.mode`, sets the `heph.mode` context key (used by `when` clauses in `package.json` menus), prompts for a reload when the mode changes, and dispatches to `src/v0/extension.ts` or `src/v1/extension.ts`.

### v1

`src/v1/bin.ts` `bin()` resolves the v1 binary (`heph.bin1` or `heph` on PATH); every v1 spawn goes through it.

`src/v1/lsp.ts` `HephLanguageClient` wraps a `vscode-languageclient` `LanguageClient` that spawns `<heph.bin1> tool build-lsp` over stdio for `hephbuild` documents. Automatic crash restarts are disabled on purpose; `heph.v1.lsp.restart` is the only retry. Failures are logged to the "heph Language Server" output channel.

`src/v1/copyaddr.ts` `CopyTargetAddress` (`heph.v1.copyTargetAddress`: palette, explorer and BUILD editor context menus) lists target addresses in a QuickPick, busy while the server answers, and copies the chosen one. An open BUILD file lists its own targets from `textDocument/documentSymbol` (`Object` symbols, alone or under the declaring call's `Function`); any other file or folder lists its package's targets from the custom `heph/packageTargets` request (`{ uri, workDoneToken? }` → `{ package, targets }`, progress as `$/progress`, errors as error responses; the server resolves the package from the URI). Requests go through `HephLanguageClient.requestClient()`. `CopyAddressCodeLens` puts a lens on each top-level symbol holding addresses (one copies at once via `heph.v1.copyAddress`, several open the picker via `heph.v1.pickAddress`, both internal), gated on `heph.v1.copyAddr.codelens`. It sends its own `documentSymbol` request (tracked as automatic) instead of reading `vscode.executeDocumentSymbolProvider`: VS Code caches symbols per document version, and the middleware's `[]` while paused would keep the lenses empty after a resume until the next edit (the outline does have that limitation).

`src/v1/activity.ts` `HephActivity` is the status bar item (v0's look: right side, priority 999, `$(heph-logo) heph`, spinning while requests are in flight; the tooltip lists them) and the pause switch (`heph.v1.autoFetch.toggle`, a click on the item, persisted in `workspaceState`). Automatic requests, i.e. every `textDocument/documentSymbol` VS Code sends through the client (outline, breadcrumbs, sticky scroll, the lenses), go through the `provideDocumentSymbols` middleware in `lsp.ts`: tracked, and answered `[]` without a request while paused (in-flight ones are cancelled). Explicit requests (the command's picker) call `client.sendRequest` directly with `activity.track(…, { auto: false })` and are never paused. Paused, the lens provider shows one on-demand lens per BUILD file.

**Run, test and debug buttons** (heph's attached targets spec, "O19": `doc`, `params`, `attach` and `endpoints` on a target; the heph-vscode step of its implementation plan; `endpoints` and `--prepare` are its "Endpoints: the design" section, which replaced `debug = {protocol, port}`). heph's resolver turns the targets attached to a file into rows, the JSON of `heph inspect file --json`: `addr`, `target {package, name, args}`, `title` (the doc's), `doc`, `at {kind file|line|symbol, line, end_line (1-based, null for a file row), symbol}`, `argv` (ready to exec; argv[0] is the heph that answered), `cwd` (the heph root), `entrypoint`, `cached`, `endpoints` (`[{name, protocol, port, dial}]`, sorted by name; a row still carrying a non-null `debug` comes from a heph built before endpoints and is dropped). Add-only; every optional field present as `null`. A row is a debug row when it has an endpoint that does not `dial` and whose protocol label is in the extension's table. Parsing and pure helpers (lens title, the endpoint argv, the `--prepare` record, rows at a line, the Test Explorer tree, attach configurations per label) are in `src/v1/rows.ts`; free ports and readiness checks in `src/v1/ports.ts`.

- `src/v1/lsp.ts`: the client syncs **every `file` document** (`documentSelector: [{scheme: "file"}]`), so the server scans buffers, and says it handles `heph.run` (`initializationOptions.runCommand: true`), without which the server serves no lenses. Every other language feature (completion, hover, formatting, symbols, …) is registered for `hephbuild` only (`scopeFeatures` passes that selector to each feature's `initialize`), so heph is not a formatter or symbol provider for every language. The server's lenses (one per row, command `heph.run`, the row as argument) pass through middleware: tracked and paused like symbols, hidden by `heph.v1.actions.codelens`, titled `$(play) <title>` or `$(debug-alt) <title>` for a row with `debug`. The server's `workspace/codeLens/refresh` handler is replaced after each start so it also fires `onDidRefreshLenses` (the store's invalidation) before re-asking for lenses.
- `src/v1/filetargets.ts` `FileTargetsStore`: one `heph/fileTargets {uri}` request per document version (all rows; the client flushes the buffer's pending change before any request), shared by the title buttons, the cursor command and the Test Explorer; `heph inspect file <path relative to the folder> --json` when the server lacks the method (MethodNotFound, remembered until restart) or is not running. Automatic requests are tracked by `HephActivity` and skipped while paused. Invalidated by the server's refresh and, for the CLI fallback, by saves (BUILD, `.star`, `.hephconfig`, `go.mod`/`go.sum`/`go.work` drop everything).
- `src/v1/runui.ts` `RunCommands`: `heph.run` (a lens click; its one argument is the row), the editor title Run menu entries `heph.v1.actions.run`/`.debug` (non-debug / debug rows; shown per file via the `heph.v1.actions.runPaths`/`debugPaths` context arrays and `resourcePath in …`, or everywhere while paused), `heph.v1.actions.atCursor` (editor context menu: rows whose range holds the cursor), `heph.v1.actions.rerun`.
- `src/v1/runner.ts` `RowRunner` runs a row's `argv` exactly, from its `cwd`, as a `heph-run` task (visible, stoppable, exit code from `onDidEndTaskProcess`). A debug row (a QuickPick when several endpoints qualify): a free port for every endpoint and a fresh invocation ID (`vsc-<hex>`); the prepare step `<argv> --endpoint <name>=P… --invocation ID --prepare --json` as a child process (progress notification, stderr to the output channel, cancellable) whose `PrepareEntry` gives `source_map` and `program`; then the same argv without `--prepare --json` as the task (the flags go before a `--` if the argv has one; nothing else is ever added); wait for the server by the label's `ready` (`connect`: a TCP probe; `listen`: the port's LISTEN state from `/proc/net/tcp` or `lsof`, never connecting, for `gdb-remote`, whose server serves one session; no timeout, ends when the run does); attach by label (`attachPlan` in rows.ts: delve → `go` remote with `substitutePath`, v8-inspector → `node` with `localRoot`/`remoteRoot`, bun-inspector → `bun` on `ws://…/heph`, debugpy → `debugpy` with `pathMappings`, gdb-remote → CodeLLDB with `target create <program>`, `relativePathBase` and `sourceMap`, dap → the `heph` debug type's `DebugAdapterServer`; any other label makes the row a plain run row); session end ↔ run end. The fake heph answers `--prepare` with a `PrepareEntry` labelling every endpoint `dap`.
- `src/v1/testing.ts` `HephTests`: Test Explorer items from `testTree` (file and line rows as items, symbol rows grouped by target with one child per symbol on its range, so VS Code's gutter icons and "Run Test at Cursor" work). A row has no test/run kind, so every non-debug row is an item, and Run All (a request with no `include`; VS Code cannot hide the button) starts nothing and says to run a file or a test instead (`declinesRunAll`). Pass/fail from the exit code only; the Debug profile runs the debug row at the same line and symbol.
- `src/v1/sessions.ts`: the `heph sessions` explorer view polls `heph/sessions` (fallback `heph session list --json`) every 1 s with a live session, 5 s otherwise (shown live first, then newest first), only while the window is focused and the view visible; a click on a session, live or ended, opens a shell terminal (a PTY, so heph draws the interactive dashboard, which holds an ended session until `q`; the shell keeps the output after it exits) and sends it `heph session attach <id>`, never cancelling anything. `trackWindowFocus` sends `heph/windowFocus {focused}` on start and on change.

`src/v1/configschema.ts` `ConfigSchemaProvider` gives `.hephconfig`, `.hephconfig2` and profiles (`*.hephconfig`, all contributed as `yaml`) a JSON Schema through the Red Hat YAML extension's `registerContributor` API (scheme `heph-config-schema`); without that extension it offers to install it and does nothing else. The schema is the stdout of `<heph.bin1> tool config-schema`, run in the config file's directory (a pinned workspace re-executes into its pinned heph, so the schema matches the parser) with a timeout, and used only on exit 0 with a JSON `$schema` key; otherwise an empty schema, logged, no retry. Results are cached per directory; a saved config or a changed `heph.bin1` re-runs the command, and only a different output bumps the generation in the schema URI so yaml-language-server, which caches by URI, refetches. The contract for consumers of the command is `docs/CONFIG_SCHEMA.md` in the heph (rheph) repo.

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

`src/v0/consts.ts` defines `Settings` (typed wrappers over `vscode.workspace.getConfiguration("heph")`) and `Commands` (id constants); v1 and `src/extension.ts` read their settings (`mode`, `bin1`) and register commands (`heph.v1.*`) inline. **These string keys must stay in sync with `package.json` `contributes`** (configuration properties, command ids, `taskDefinitions`, menu `when` clauses). The `TargetTaskDefinition` interface in `v0/taskprovider.ts` likewise mirrors the `heph` `taskDefinitions` entry. Changing one requires changing the other.

## Conventions

- TypeScript strict mode; CommonJS; target ES2020. Use `import path = require("path")` style for node builtins (matches existing code).
- In v0, use the `logger` (`src/v0/logger.ts` / `LoggingService.ts`) instead of `console.log` for anything kept; surface errors to users with `vscode.window.showErrorMessage`, guarding repeated errors with a `didShowPromiseError`-style flag. In v1, log to the LSP output channel and offer a "Show Log" action on errors.
- `syntaxes/` holds the TextMate grammar (`hephbuild.tmLanguage.json`) and language config; `icons/` holds the file/logo icons referenced from `package.json`.

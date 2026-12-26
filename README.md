# heph for Visual Studio Code

Write `BUILD` files with completion and docs, and run, test and debug your code
from the editor, with [heph](https://hephbuild.github.io), the runtime for your
repo.

[Docs](https://hephbuild.github.io/docs) ·
[Your first build](https://hephbuild.github.io/docs/guides/first-build) ·
[Editor setup](https://hephbuild.github.io/docs/guides/editor-setup) ·
[Source](https://github.com/hephbuild/heph-vscode)

## Features

- **Run and test buttons** above the code they belong to, in the editor title
  and in the Test Explorer. Each one is a heph target, so you can run the same
  thing from a terminal.
- **One-click debugging** for targets that serve a debugger. heph builds and
  starts the target, and VS Code attaches: Go, Node.js, Chrome, Bun, Python or
  LLDB.
- **Smart `BUILD` files.** Syntax highlighting, completion for targets, drivers
  and addresses, docs on hover, go to definition, outline, and format on save.
- **Checked `.hephconfig`.** Completion and validation that match the heph
  version your workspace uses.
- **Copy target addresses** from a `BUILD` file, or right-click any file or
  folder to search the targets of its package. Each is listed with the first
  line of its doc.
- **Inspect targets.** See a target's spec, definition, dependencies and
  dependents as heph reports them, laid out to be read, every address a link to
  that target. Open it from the **inspect** button beside any run, debug or copy
  address button, a test's context menu, the button on a target in a list, or
  **heph: inspect target**. A slow one shows its progress and can be cancelled.
- **Live sessions.** The *heph sessions* view in the Explorer lists the
  workspace's runs, whether a button, a terminal or an agent started them.
  Click one to attach to it.

## Quick start

1. Install heph (Linux, or macOS on Apple silicon):

   ```sh
   curl -fsSL https://hephbuild.github.io/install.sh | sh
   ```

2. Open a folder with a `.hephconfig` at its root. The extension starts by
   itself, and **heph** appears in the status bar.
3. Open a `BUILD` file, and start typing.

New to heph? [Your first build](https://hephbuild.github.io/docs/guides/first-build)
takes you from an empty folder to a cached target.

## Put a button on your code

Attach a target to a file, and its button shows up there:

```python
# db/BUILD
target(
    name = "migrate",
    driver = "bash",
    entrypoint = True,
    doc = "Apply migrations",
    deps = {"migrate": "//tools:migrate"},
    run = '"$SRC_migrate" up',
    attach = ["migrations/*.sql"],
)
```

Every migration now has an **Apply migrations** button. Buttons can also sit on
a line or on each test function, and heph's
[Go plugin](https://hephbuild.github.io/docs/plugins/go) adds them to Go tests
for you. See [attached targets](https://hephbuild.github.io/docs/guides/attached-targets).

## Works with

Some features use another extension. You get an offer to install it when it's
needed.

| For | Extension |
|---|---|
| `.hephconfig` completion and validation | [YAML](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml) |
| Debugging Go | [Go](https://marketplace.visualstudio.com/items?itemName=golang.go) |
| Debugging Python | [Python Debugger](https://marketplace.visualstudio.com/items?itemName=ms-python.debugpy) |
| Debugging native code | [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb) |
| Debugging Bun | [Bun](https://marketplace.visualstudio.com/items?itemName=oven.bun-vscode) |

## Settings

| Setting | Default | What it does |
|---|---|---|
| `heph.bin1` | `heph` on `PATH` | Path to the heph binary |
| `heph.v1.actions.codelens` | `true` | Show run and debug buttons above the code |
| `heph.v1.copyAddr.codelens` | `true` | Show copy address buttons in `BUILD` files |
| `heph.telemetry.enabled` | `true` | Send anonymous usage data ([details](#telemetry)) |
| `heph.mode` | `v1` | Set to `v0` for the previous generation of heph, whose binary is set by `heph.bin` |

Something not working? Run **heph: restart language server** from the Command
Palette, look at the **heph Language Server** output channel, or
[open an issue](https://github.com/hephbuild/heph-vscode/issues).

## Telemetry

The extension reports anonymous usage data to PostHog (EU region), to learn how
many people use it and which features matter. It is on by default. **To turn it
off, set `heph.telemetry.enabled` to `false`** in your user settings. Any one of
these turns it off too:

- VS Code's own `telemetry.telemetryLevel`, set to anything but `all`
- the environment variable `HEPH_DISABLE_TELEMETRY`, set to anything
- `telemetry: { enabled: false }` in the `.hephconfig` of the workspace (not in
  a profile)

It takes effect at once; events not sent yet are dropped.

| Event | When |
|---|---|
| `vscode_installed` | once per installation, the first time it runs with telemetry on |
| `vscode_activated` | the extension starts in a window |
| `vscode_feature_used` | a command or button is used, with its name (`feature`: `run`, `debug`, `copy_address`, …) and where it was used from (`source`: `lens`, `editor_title`, `test_explorer`, `command`, …). Completion, hover, go to definition, formatting, `.hephconfig` completion and opening the sessions view count once per window. A Test Explorer run has its number of items, attaching to a session whether it was live, inspecting a target which of its sections and whether as raw JSON |

Every event also carries the extension's ID and version, the mode (`v0` or
`v1`), the editor's name and version, the OS and CPU architecture, the kind of
remote (`ssh-remote`, `wsl`, …, never its host), and two random identifiers: one
for the installation, and the install ID of the heph CLI
(`~/.config/heph/telemetry-id`, created if missing). Sharing the latter means
usage of the CLI and of the extension on one machine can be linked to each
other, though not to a person.

Never sent: target addresses, file names or paths, code, setting values, error
messages, user or host names. Location lookup from the IP address is disabled
and no person profile is created.

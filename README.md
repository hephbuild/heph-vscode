# heph

This is the extension to support the [heph](https://github.com/hephbuild/heph) build system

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
| `vscode_feature_used` | a command or button is used, with its name (`feature`: `run`, `debug`, `copy_address`, …) and where it was used from (`source`: `lens`, `editor_title`, `test_explorer`, `command`, …). Completion, hover, go to definition, formatting, `.hephconfig` completion and opening the sessions view count once per window. A Test Explorer run has its number of items, attaching to a session whether it was live |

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

## Development setup

### Devenv

    echo "trusted-users = root $(whoami)" | sudo tee -a /etc/nix/nix.custom.conf && sudo launchctl kickstart -k system/org.nixos.nix-daemon


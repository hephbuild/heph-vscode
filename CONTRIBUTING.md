# Contributing

Node 24 is pinned in `devenv.nix` and `.nvmrc`. With it installed:

```sh
npm ci
npm run watch   # rebuild on change
npm test        # type-check, bundle, lint, then the suite in a real VS Code
```

Press F5 in VS Code to try the extension in an Extension Development Host.

## Devenv

The repository also has a [devenv](https://devenv.sh) shell. It needs your user
to be trusted by the Nix daemon; on macOS:

```sh
echo "trusted-users = root $(whoami)" | sudo tee -a /etc/nix/nix.custom.conf && sudo launchctl kickstart -k system/org.nixos.nix-daemon
```

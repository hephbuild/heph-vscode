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

## Releasing

There are two extensions on the Marketplace, both published by GitHub Actions:

| Extension | Published by | Version |
| --- | --- | --- |
| `hephbuild.heph` | pushing a `v1.MINOR.PATCH` tag (`release.yml`) | the tag's |
| `hephbuild.heph-nightly` | every push to `master` (`nightly.yml`) | computed |

To make a mainline release:

1. In `CHANGELOG.md`, move what is under `[Unreleased]` to a section for the new
   version, and merge that to `master`. The changelog ships in the extension.
   Leave the version in `package.json` alone: the workflow sets it from the tag.
2. Optionally, do a dry run, which logs in and builds but publishes nothing. The
   `.vsix` is attached to the run, to install and try:

   ```sh
   gh workflow run release.yml -f tag=v1.2.3
   ```

3. Tag `master` and push the tag:

   ```sh
   git fetch origin
   git tag v1.2.3 origin/master
   git push origin v1.2.3
   ```

The workflow publishes to the Marketplace, then creates the GitHub Release with
the `.vsix` and generated notes. The version must be higher than the last one
released. Tags such as `v1.2` or `v1.2.3-rc.1` are refused: the Marketplace takes
only `MAJOR.MINOR.PATCH`.

If a run fails, re-run it: a version already on the Marketplace is skipped. A
published version cannot be replaced, so fix a bad release with a new one.

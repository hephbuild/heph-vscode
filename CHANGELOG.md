# Change Log

All notable changes to the "heph-vscode" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

- v1: the target picker opens in an editor tab, where long titles and addresses wrap instead of being cut
- v1: a new heph version (the pin in `.hephconfig`, `heph.bin1`) restarts the language server and refreshes everything heph answered
- v1: fix `.hephconfig` completion sometimes keeping the old schema after a save
- Requires VS Code 1.111 or later
- Anonymous usage telemetry, turned off by `heph.telemetry.enabled` (see the README)
- heph (Nightly) stays inactive, and says so, while the mainline extension is enabled too
- Initial release
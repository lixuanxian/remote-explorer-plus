# Remote Explorer Plus contributor guide

This repository builds the desktop VS Code extension `kgraph-ai.remote-explorer-plus`. Commands and settings use `remoteExplorerPlus`. Keep the extension ID stable across upgrades.

- Use English for code, documentation and Git commits. Use Chinese for conversation and progress updates.
- Preserve the native OpenSSH behavior. Keep SSH settings machine-scoped, pass client arguments separately and validate host aliases and remote paths. The three Plus actions must never provision VS Code Server.
- Keep interactive SSH and SFTP authentication in native terminals. Keep the browser non-interactive. Preserve bounded memory, cancellation, temporary-file cleanup and 64-bit offsets for transfers.
- Keep maintained tests in `test/` and build tools in `scripts/`. Keep generated packages, profiles, logs and temporary fixtures in ignored `.local/`. Use Bash with LF for shell scripts.
- Run `npm ci`, `npm test`, `npm run test:extension` and `npm run package`. For integration changes run `npm run test:official` and `npm run test:folders` with the Microsoft extensions installed. Inspect the VSIX allowlist before releasing.
- Release from `lixuanxian/remote-explorer-plus` with [.github/workflows/release.yml](.github/workflows/release.yml). Use the GitHub `marketplace` environment with branch `main` and tag `v*` rules. Keep the publisher policy scoped to this repository, `release.yml` and `marketplace`. Follow [docs/publishing.md](docs/publishing.md). Use OIDC and verify the published version on GitHub and Marketplace.

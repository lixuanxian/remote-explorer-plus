# Publishing Remote Explorer Plus

The [release workflow](../.github/workflows/release.yml) tests the extension, creates a GitHub Release and publishes the same VSIX to [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=kgraph-ai.remote-explorer-plus). The publisher ID is `kgraph-ai`. Keep users on that ID for updates.

## Set up trust

In [GitHub Environments](https://github.com/lixuanxian/remote-explorer-plus/settings/environments), create `marketplace`. Under **Deployment branches and tags**, select **Selected branches and tags**. Add a branch rule for `main` and a tag rule for `v*`.

Open [kgraph-ai → Trusted Publishing](https://marketplace.visualstudio.com/manage/publishers/kgraph-ai/trustedpublishing) with a publisher administrator account. Choose **Create** if the policy is missing. Match all the fields below.

| Field | Value |
| --- | --- |
| Policy name | `Remote Explorer Plus release` |
| Repository owner | `lixuanxian` |
| Repository | `remote-explorer-plus` |
| Workflow | `release.yml` |
| Environment | `marketplace` |

Only the Marketplace job has `id-token: write`. It validates the downloaded VSIX against the build's SHA-256 digest and runs the locked `vsce publish --oidc --packagePath`. No personal access token is needed. See the [VS Code Trusted Publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing).

## Release and verify

1. Update the version and changelog, review the files to be published, test, and push the release commit to `main`.
2. Use one release trigger. Run [Release VSIX](https://github.com/lixuanxian/remote-explorer-plus/actions/workflows/release.yml) on `main` to use the manifest version, or push a stable tag such as `v0.3.0` on the intended commit. Manual dispatch creates a missing tag. An existing tag must point to that commit.
3. Check both workflow jobs. Verify the tagged commit and `remote-explorer-plus-<version>.vsix` under [GitHub Releases](https://github.com/lixuanxian/remote-explorer-plus/releases). Check the version on Marketplace after validation. Search for `@id:kgraph-ai.remote-explorer-plus` in desktop VS Code.

## Recover a failed release

If the OIDC exchange fails, compare the publisher policy fields against the actual repository, workflow and deployment environment. Check that the version is absent from Marketplace, then use **Re-run failed jobs** on the original workflow run. This preserves the GitHub Release and its artifact. A rerun uses the original workflow revision. If code or package contents must change, create a new version and leave the released tag intact.

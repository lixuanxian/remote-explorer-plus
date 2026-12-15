# Remote Explorer Plus

Remote Explorer Plus adds three actions to SSH hosts and their recent folders in Microsoft's **Remote Explorer**. Each action uses local OpenSSH. The host only needs SSH access and, for file transfers, the SFTP subsystem. These actions never install VS Code Server.

## Connect

In desktop VS Code 1.101 or later, search Extensions for `@id:kgraph-ai.remote-explorer-plus` or install the VSIX from [GitHub Releases](https://github.com/lixuanxian/remote-explorer-plus/releases) using **Extensions → … → Install from VSIX…**. Open **Remote Explorer → Remotes (Tunnels/SSH) → SSH**, then hover over a host or right-click it.

If you tried a preview build under the ID `local-tools.remote-explorer-plus`, uninstall that preview and reload VS Code before enabling this edition. The two IDs share commands and views.

| Action | What opens |
| --- | --- |
| **Connect with Terminal** | An integrated terminal running the local `ssh` client. Use `exit` to close the shell. |
| **Connect with SFTP** | An interactive `sftp>` prompt. Use `lcd` to choose the local directory, `get` to download, `put` to upload and `bye` to disconnect. |
| **Browse Files with SFTP** | An expandable tree under **Explorer → SSH & SFTP**. Click a file to open it, then save in VS Code to write it back. |

The extension pack requests [Remote Explorer](https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-explorer), [Remote - SSH](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh) and [Remote - Tunnels](https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-server). VS Code reuses installed components and retrieves missing ones from the Marketplace. Microsoft provides the original window, folder history, configuration and tunnel actions. Those actions retain their normal behavior and can require VS Code Server. For a small host, choose one of the three actions above.

If Remote Explorer or Remote - SSH is disabled or unavailable, **Explorer → SSH & SFTP** lists configured hosts directly. This fallback provides native SSH and SFTP. Microsoft features require the corresponding extensions. With both extensions active, the extra tree appears only while browsing files.

Select a recent folder to start the remote shell, SFTP prompt or file browser in that directory. The browser reuses an existing connection to the same host. Workspace entries open their containing directory. Opening a shell at a specific path requires a POSIX-compatible remote shell. Remote Explorer uses the same menu for SSH and tunnel folders, so the commands may also appear on tunnel folders. They refuse non-SSH connections.

The terminals use the local home directory as the working directory on your computer. They handle password, passphrase and host-key prompts directly. Verify the host key with the server administrator before accepting it.

The same actions are available in the Command Palette under **Remote Explorer Plus**. Choose **Enter SSH Destination…** to connect without adding a host. Examples include `lab`, `alice@lab.example.org:2222` and `alice@[2001:db8::1]:22`.

## SSH configuration

The host picker and fallback view list explicit aliases from `~/.ssh/config`, including multiple aliases on a Host line and Include files. Wildcards and negated patterns are omitted. OpenSSH evaluates your actual connection settings, including keys, users, ports and jump hosts. The extension does not store passwords. If the selected host cannot be matched to a local alias, the picker opens for confirmation.

Use **Add SSH Host** to insert an editable snippet. Adjust it and save the file. For example, a small server might use this configuration.

```ssh-config
Host lab
  HostName lab.example.org
  User alice
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
```

Saving the main configuration refreshes the list. Use **Refresh** after changing included files or editing outside VS Code.

| User setting | Default | Purpose |
| --- | --- | --- |
| `remoteExplorerPlus.configFile` | Empty | Inherit `remote.SSH.configFile` or use OpenSSH defaults. Set an absolute or `~/` path to override. |
| `remoteExplorerPlus.sshPath` | Empty | Inherit `remote.SSH.path` or use `ssh` on PATH. Set an executable name or absolute path to override. |
| `remoteExplorerPlus.sftpPath` | `sftp` | Local SFTP executable name or absolute path. |

Use a trusted local VS Code window with OpenSSH on PATH. These settings are machine-scoped. Supply executable paths without command-line options.

## File browser

**Browse Files with SFTP** requests the SFTP v3 subsystem through a single local `ssh -s` process per connected host. It needs non-interactive authentication, such as a key loaded into an SSH agent, and an already verified host. For password login or a first connection, use **Connect with SFTP**.

- Right-click a connected host to change directories or disconnect. Right-click directories to upload and files to download. Disconnecting the browser leaves interactive terminals alone.
- **Upload File** and **Download File** stream regular files in chunks without a configured size limit. A cancellable notification shows percentage and bytes transferred. Transfers use temporary files and replace the destination after completion. Keep enough free space for the incoming file.
- The 32 MiB limit applies only when opening a file in the editor. Use **Download File** for larger files. The browser shows regular files and directories with UTF-8 names. Use the interactive client for symlinks, special files and operations such as removing or renaming files.
- Saves use a temporary sibling file and the OpenSSH POSIX rename extension for replacement. The directory must be writable. Existing basic permission bits are copied. Replacing a file can change ownership, ACLs, hard links and other metadata. New uploads start with mode `0600`.
- Refresh the tree for external changes. The extension does not poll the host or synchronize edits by other users. Reconnect explicitly after closing the browser or reloading the window.

## Development

Use Node.js 24, run `npm ci` and press F5. The packaged extension has no runtime npm dependencies. See the [publishing guide](https://github.com/lixuanxian/remote-explorer-plus/blob/main/docs/publishing.md) for the release workflow and Trusted Publishing configuration.

| Command | Result |
| --- | --- |
| `npm test` | Compile and run configuration, argument and file-transfer tests. Set `SFTP_SERVER` to an OpenSSH sftp-server executable if it is not auto-detected. |
| `npm run test:extension` | Run VS Code with an isolated profile and a loopback SSH fixture. Set `VSCODE_EXECUTABLE_PATH` to use your local VS Code executable. |
| `npm run test:official` | Click the three SSH host actions in an isolated VS Code window using the official extensions from `~/.vscode/extensions` or `REP_OFFICIAL_EXTENSIONS`. |
| `npm run test:folders` | Check all three folder actions in the official Remote Explorer view with test SSH history and a loopback server. |
| `npm run build:icons` | Render the extension logo and generate light and dark action icons. |
| `npm run package` | Build a VSIX under `.local/artifacts/`. |

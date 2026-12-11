# Agy QuickPick

![Agy QuickPick](https://raw.githubusercontent.com/ultimalien/agy-quickpick/main/.github/social-preview.png)

Toggle which Antigravity MCP servers and Skills are active per project from a single QuickPick (`Ctrl+Alt+M`)—keeping your agent context lean and auto-synced. Selections are stored internally per workspace in IDE storage (`workspaceState`)—without creating files or exposing secrets inside your repositories—and automatically synced to `~/.gemini/config/` whenever you switch projects or IDE windows.

## How It Works

- **Automatic initialization & migration**: on startup, when opening the catalog folder, when syncing, or when changing catalog path settings, Agy QuickPick automatically ensures `skills/` and `mcp_config.json` exist inside the extension's IDE global storage (`context.globalStorageUri`, or your custom `catalogDir`). If upgrading from v1.x with an existing `~/agy-quickpick` catalog—or when pointing `catalogDir` / `mcpCatalogPath` / `skillsCatalogDir` to a new empty location—your `mcp_config.json` and `skills/` are copied automatically without deleting the previous folder. Any new MCPs added manually to `~/.gemini/config/mcp_config.json` are merged into the catalog without overwriting existing entries.
- **Master MCP catalog**: reads `<catalogDir>/mcp_config.json` (defaults to the IDE's extension global storage; configurable).
- **Master Skills catalog**: scans subfolders containing `SKILL.md` inside `<catalogDir>/skills/` (a path Antigravity does not auto-discover globally).
- **Open Catalog Folder**: run **`Agy QuickPick: Open Catalog Folder`** from the Command Palette to ensure the catalog is initialized and open the catalog directory in your OS file explorer so you can easily edit `mcp_config.json` or drop folders into `skills/`.
- **Unified selector (`Ctrl+Alt+M`)**: opens a single multi-select QuickPick with **MCPs** and **Skills** sections. When confirmed with `Enter`:
  - Saves only the selected MCP and Skill IDs in the IDE's internal `workspaceState` (no files written to your repo, no tokens/credentials copied into project folders).
  - Resolves the selected MCPs from the master catalog (expanding `${workspaceFolder}` and directory restriction flags such as `--allow-dir`, `--allowed-dir`, `--allowed-dirs`, `--root-dir`, `--workspace-dir`) and syncs them to `~/.gemini/config/mcp_config.json`.
  - Updates `~/.gemini/config/skills.json` with the skills catalog entry using `include_only`, preserving `inherits` and any other global entries (selecting 0 skills removes the catalog entry).
  - Runs `workbench.action.webview.reloadWebviewAction` once only if a global config file on disk actually changed.
- **Move skills between global and catalog**: **`Agy QuickPick: Move Skills Between Global and Catalog`** lets you choose which skills stay always-on globally in `~/.gemini/config/skills/` and which move into the per-project catalog at `<catalogDir>/skills/`.
- **Move skills between workspace and catalog**: **`Agy QuickPick: Move Skills Between Workspace and Catalog`** lets you move skills between the current project's `<workspace>/.agents/skills/` folder and the reusable catalog at `<catalogDir>/skills/`, automatically updating the workspace's active skill profile and syncing `~/.gemini/config/skills.json`.
- **Automatic sync & refresh**: when opening the IDE, switching project windows, changing multi-root workspace folders, changing `agy-quickpick.*` settings, or running **`Agy QuickPick: Sync MCPs and Skills to Global`** (which also merges any new global MCPs into the catalog first), updates `~/.gemini/config/mcp_config.json` (leaving `{ "mcpServers": {} }` if the project has no MCPs selected) and `~/.gemini/config/skills.json` (removing the catalog entry if the project has no skills selected). Skips writing and reloading if files are already identical.
- **Localization**: supports English (default) and Spanish (`es`) automatically based on the IDE display language (`package.nls*.json` and `l10n/bundle.l10n*.json`).

## Settings

All paths are configurable via IDE settings (`agy-quickpick.*`) and support `~` and `${userHome}`:

- `agy-quickpick.catalogDir` (default: `""` → IDE extension global storage): optional base directory override for the catalog.
- `agy-quickpick.mcpCatalogPath` (optional): path to the master MCP catalog file; defaults to `<catalogDir>/mcp_config.json` when empty.
- `agy-quickpick.skillsCatalogDir` (optional): path to the skills catalog folder; defaults to `<catalogDir>/skills` when empty.
- `agy-quickpick.globalConfigDir` (default: `~/.gemini/config`): Antigravity global configuration directory.
- `agy-quickpick.projectConfigDir` (default: `.agents`): Antigravity workspace configuration directory inside each project (used to locate `<workspace>/<projectConfigDir>/skills/` when moving skills between workspace and catalog).
- `agy-quickpick.pathFormat` (default: `posix`): single standard path format written to both `mcp_config.json` and `skills.json` (`posix` = forward slashes `/` and uppercase drive letter on Windows, e.g. `C:/Users/...`; `native` = OS-native separators).

## Usage

- Keyboard shortcut: `Ctrl+Alt+M` (`Cmd+Alt+M` on macOS) opens **`Agy QuickPick: Select MCPs and Skills`**.
- Command Palette (`Ctrl+Shift+P`):
  - **`Agy QuickPick: Select MCPs and Skills`**
  - **`Agy QuickPick: Select MCPs`**
  - **`Agy QuickPick: Select Skills`**
  - **`Agy QuickPick: Move Skills Between Global and Catalog`**
  - **`Agy QuickPick: Move Skills Between Workspace and Catalog`**
  - **`Agy QuickPick: Sync MCPs and Skills to Global`**
  - **`Agy QuickPick: Open Catalog Folder`**

## Install

Install directly from Open VSX / Antigravity IDE Extensions by searching for **`Agy QuickPick`** (`ultimalien.agy-quickpick`), or via CLI:

```powershell
antigravity-ide --install-extension ultimalien.agy-quickpick
```

## Package and Install Locally

```powershell
powershell -ExecutionPolicy Bypass -File .\build-vsix.ps1
$version = (Get-Content .\package.json -Raw | ConvertFrom-Json).version
antigravity-ide --install-extension ".\agy-quickpick-$version.vsix" --force
```

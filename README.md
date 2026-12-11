# Agy QuickPick

![Agy QuickPick](.github/social-preview.png)

Toggle which Antigravity MCP servers and Skills are active per project from a single QuickPick (`Ctrl+Alt+M`). Selections are stored per workspace (`.agents/mcp_config.json` and `.agents/skills.json`) and automatically synced to `~/.gemini/config/` whenever you switch projects or IDE windows—keeping your agent context lean and focused.

## How It Works

- **Safe first-time initialization & catalog import**: on first startup (or when running **`Agy QuickPick: Initialize Catalog`**), creates `~/agy-quickpick/skills/` if missing and seeds `~/agy-quickpick/mcp_config.json` with any existing servers from `~/.gemini/config/mcp_config.json` without wiping your active global MCPs until you configure the project. If the catalog already exists, any new MCPs added manually to `~/.gemini/config/mcp_config.json` are merged into the catalog without overwriting existing entries. Offers quick actions to select MCPs/Skills or move skills into the catalog.
- **Master MCP catalog**: reads `~/agy-quickpick/mcp_config.json` (configurable).
- **Master Skills catalog**: scans subfolders containing `SKILL.md` inside `~/agy-quickpick/skills/` (a path Antigravity does not auto-discover globally).
- **Unified selector (`Ctrl+Alt+M`)**: opens a single multi-select QuickPick with **MCPs** and **Skills** sections. When confirmed with `Enter`:
  - Writes the selected MCPs to `<workspace>/.agents/mcp_config.json` (expanding `${workspaceFolder}` and directory restriction flags such as `--allow-dir`, `--allowed-dir`, `--allowed-dirs`, `--root-dir`, `--workspace-dir`) and syncs them to `~/.gemini/config/mcp_config.json`.
  - Updates `<workspace>/.agents/skills.json` with the skills catalog entry using `include_only`, preserving `inherits` and any other project entries (selecting 0 skills removes the catalog entry, leaving `"entries": []` if no others exist), and automatically syncs to `~/.gemini/config/skills.json`.
  - Runs `workbench.action.webview.reloadWebviewAction` once only if a file on disk actually changed.
- **Move skills between global and catalog**: **`Agy QuickPick: Move Skills Between Global and Catalog`** lets you choose which skills stay always-on globally in `~/.gemini/config/skills/` and which move into the per-project catalog at `~/agy-quickpick/skills/`.
- **Automatic sync & refresh**: when opening the IDE, switching project windows, changing multi-root workspace folders, changing `agy-quickpick.*` settings, or running manual sync, updates `~/.gemini/config/mcp_config.json` (leaving `{ "mcpServers": {} }` if the project has no `.agents/mcp_config.json`) and `~/.gemini/config/skills.json` (removing the catalog entry if the project has no `.agents/skills.json`). Skips writing and reloading if files are already identical.
- **Localization**: supports English (default) and Spanish (`es`) automatically based on the IDE display language (`package.nls*.json` and `l10n/bundle.l10n*.json`).

## Settings

All paths are configurable via IDE settings (`agy-quickpick.*`) and support `~` and `${userHome}`:

- `agy-quickpick.catalogDir` (default: `~/agy-quickpick`): base directory for the catalog.
- `agy-quickpick.mcpCatalogPath` (optional): path to the master MCP catalog file; defaults to `<catalogDir>/mcp_config.json` when empty.
- `agy-quickpick.skillsCatalogDir` (optional): path to the skills catalog folder; defaults to `<catalogDir>/skills` when empty.
- `agy-quickpick.globalConfigDir` (default: `~/.gemini/config`): Antigravity global configuration directory.
- `agy-quickpick.projectConfigDir` (default: `.agents`): folder inside each project where `mcp_config.json` and `skills.json` are stored.
- `agy-quickpick.pathFormat` (default: `posix`): single standard path format written to both `mcp_config.json` and `skills.json` (`posix` = forward slashes `/` and uppercase drive letter on Windows, e.g. `C:/Users/...`; `native` = OS-native separators).

## Usage

- Keyboard shortcut: `Ctrl+Alt+M` (`Cmd+Alt+M` on macOS) opens **`Agy QuickPick: Select MCPs and Skills`**.
- Command Palette (`Ctrl+Shift+P`):
  - **`Agy QuickPick: Select MCPs and Skills`**
  - **`Agy QuickPick: Select MCPs`**
  - **`Agy QuickPick: Select Skills`**
  - **`Agy QuickPick: Move Skills Between Global and Catalog`**
  - **`Agy QuickPick: Sync MCPs and Skills to Global`**
  - **`Agy QuickPick: Initialize Catalog`**

## Install

Install directly from Open VSX / Antigravity IDE Extensions by searching for **`Agy QuickPick`** (`ultimalien.agy-quickpick`), or via CLI:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension ultimalien.agy-quickpick
```

## Package and Install Locally

```powershell
powershell -ExecutionPolicy Bypass -File .\build-vsix.ps1
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension .\agy-quickpick-<version>.vsix --force
```

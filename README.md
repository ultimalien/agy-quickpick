<h1 align="center">
  <img src="https://raw.githubusercontent.com/ultimalien/agy-quickpick/main/.github/banner.png" alt="Agy QuickPick" width="100%" />
</h1>

Keep your full catalog of Antigravity customizations (MCPs, Skills, and Plugins) ready, and pick only the ones you want **active** per project from the Unified QuickPick (`Ctrl+K Q`)—so heavy tools you rarely need don't bloat your agent's context.

<p align="center">
  <img src="https://raw.githubusercontent.com/ultimalien/agy-quickpick/main/.github/demo.gif" alt="Agy QuickPick demo" width="680" />
</p>

## How It Works

- **Master MCP catalog**: reads your available MCP definitions from `<catalogDir>/mcp_config.json`, stored by default in the IDE's extension global storage.
- **Master Skills catalog**: scans subfolders containing `SKILL.md` inside `<catalogDir>/skills/`, a path Antigravity does not auto-discover globally.
- **Hybrid Plugins management**: discovers both native Marketplace plugins installed in `~/.gemini/config/plugins/` and external plugins placed in `<catalogDir>/plugins/` (each containing a `plugin.json` manifest).
- **Automatic catalog setup**: initializes the catalog automatically on startup and whenever you open, sync, or change catalog paths. Pointing catalog settings to a new empty location copies your existing catalog without deleting the previous folder.
- **Global MCP import**: any MCPs added manually to `~/.gemini/config/mcp_config.json` are automatically merged into your catalog without overwriting existing entries.
- **Open catalog folder**: opens the catalog directory directly in your OS file explorer from the Command Palette, making it easy to edit `mcp_config.json` or drop folders into `skills/` and `plugins/`.
- **Unified QuickPick (`Ctrl+K Q`)**: opens a single multi-select QuickPick with **MCPs**, **Skills**, and **Plugins** sections. When confirmed with `Enter`:
  - Saves only the selected MCP, Skill, and Plugin IDs in the IDE's internal `workspaceState`, without writing files or copying credentials into your repository.
  - Resolves the selected MCPs from the master catalog—expanding `${workspaceFolder}` and directory restriction flags such as `--allow-dir`—and syncs them to `~/.gemini/config/mcp_config.json`.
  - Updates `~/.gemini/config/skills.json` with the selected catalog skills using `include_only`, preserving `inherits` and any other global entries, or removes the catalog entry if none are selected.
  - Syncs selected external catalog plugins to `~/.gemini/config/plugins.json` using `include_only`, and atomically updates `plugins.<dir>.enabled` in `~/.gemini/config/config.json` for installed Marketplace plugins (preserving all other settings, permissions, and built-in plugins).
  - Reloads the IDE webview once only if a global config file on disk actually changed.
- **Move skills and plugins between global and catalog**: choose which skills or plugins stay in `~/.gemini/config/skills/` or `~/.gemini/config/plugins/` and which move into the per-project catalog at `<catalogDir>/skills/` or `<catalogDir>/plugins/`.
- **Move skills and plugins between workspace and catalog**: move skills or plugins between the current project's `<workspace>/.agents/` folder and the reusable catalog, automatically updating the workspace's active profile and syncing global config.
- **Automatic sync & refresh**: automatically updates `~/.gemini/config/mcp_config.json`, `~/.gemini/config/skills.json`, `~/.gemini/config/plugins.json`, and `~/.gemini/config/config.json` when opening the IDE, switching project windows, changing multi-root workspace folders, updating `agy-quickpick.*` settings, or running a manual sync. Skips writing and reloading if files are already identical.
- **Localization**: supports English and Spanish automatically based on the IDE display language.

## Settings

Configurable via IDE settings under `agy-quickpick.*`. Path settings support `~` and `${userHome}`:

- `agy-quickpick.catalogDir` (default: IDE extension global storage): custom base directory for the catalog.
- `agy-quickpick.mcpCatalogPath` (default: `<catalogDir>/mcp_config.json`): custom path to the master MCP catalog file.
- `agy-quickpick.skillsCatalogDir` (default: `<catalogDir>/skills`): custom path to the skills catalog folder.
- `agy-quickpick.pluginsCatalogDir` (default: `<catalogDir>/plugins`): custom path to the external plugins catalog folder.
- `agy-quickpick.globalConfigDir` (default: `~/.gemini/config`): Antigravity global configuration directory.
- `agy-quickpick.projectConfigDir` (default: `.agents`): workspace configuration folder used to locate local project skills and plugins.
- `agy-quickpick.pathFormat` (default: `posix`): path format written to `mcp_config.json`, `skills.json`, and `plugins.json` — `posix` uses `/` (e.g. `C:/Users/...`) and `native` uses OS-native separators.
- `agy-quickpick.showSkillDescriptions` (default: `false`): show skill and plugin descriptions next to item names in the QuickPick (search always matches descriptions even when hidden).
- `agy-quickpick.sectionOrder` (default: `["mcps", "skills", "plugins"]`): exact order of sections in the unified QuickPick (e.g. `["plugins", "skills", "mcps"]`). Any omitted section is appended at the end. Legacy string values (`mcpsFirst`, `skillsFirst`, `pluginsFirst`) remain supported.

## Usage

- Keyboard shortcut: `Ctrl+K Q` (`Cmd+K Q` on macOS) opens **`Agy QuickPick: Select All Active Customizations`**.
- Command Palette (`Ctrl+Shift+P`):
  - **`Agy QuickPick: Select All Active Customizations`**
  - **`Agy QuickPick: Select Active MCPs`**
  - **`Agy QuickPick: Select Active Skills`**
  - **`Agy QuickPick: Select Active Plugins`**
  - **`Agy QuickPick: Move Skills Between Global and Catalog`**
  - **`Agy QuickPick: Move Skills Between Workspace and Catalog`**
  - **`Agy QuickPick: Move Plugins Between Global and Catalog`**
  - **`Agy QuickPick: Move Plugins Between Workspace and Catalog`**
  - **`Agy QuickPick: Sync All Customizations with Global`**
  - **`Agy QuickPick: Open Catalog Folder`**

## Install

Install directly from [Open VSX](https://open-vsx.org/extension/ultimalien/agy-quickpick) / Antigravity IDE Extensions by searching for **`Agy QuickPick`** (`ultimalien.agy-quickpick`), or via CLI:

```powershell
antigravity-ide --install-extension ultimalien.agy-quickpick
```

## Package and Install Locally

```powershell
powershell -ExecutionPolicy Bypass -File .\build-vsix.ps1; $version = (Get-Content .\package.json -Raw | ConvertFrom-Json).version; antigravity-ide --install-extension ".\agy-quickpick-$version.vsix" --force
```


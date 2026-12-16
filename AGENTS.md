# AGENTS.md — Agy QuickPick

Zero-dependency CommonJS VS Code / Antigravity extension (`ultimalien.agy-quickpick`).

## Architecture (Strict DAG — import only from lower layers)

- **L0 Base:** `src/constants.js` (keys/defaults) · `src/fsUtils.js` (paths posix/native, JSON/JSONC, atomic/diff JSON writes, `pathExists`, `moveDirectory`)
- **L1 Runtime:** `src/vscodeUtils.js` (`t()`, settings, `getGlobalPaths`, workspace helpers, `reloadIdeWindow`, `openDirectoryInOs`) · `src/workspaceState.js` (per-workspace profile storage)
- **L2 UI & Domains (domains must NEVER import each other):**
  - `src/quickpick.js` (`showMultiQuickPickWithButtons`, item button handlers, `resolveSectionOrder`)
  - `src/mcps.js` · `src/skills.js` (+ `src/skillsCommands.js`) · `src/plugins.js` (+ `src/pluginsCommands.js`) (each owns its state, sync, and standalone commands)
- **L3 Orchestrators:** `src/catalogInit.js` (init, migration, `openCatalogFolder`, `syncCurrentWorkspace`) · `src/selectContext.js` (unified QuickPick)
- **L4 Entry:** `extension.js` (`activate`, `deactivate`, command/watcher registration, public API re-exports)

## Where to Edit

- **New helper:** check `fsUtils.js`, `vscodeUtils.js`, `workspaceState.js`, `quickpick.js` first—never duplicate.
- **MCPs / Skills / Plugins:** only `src/mcps.js` / `src/skills.js` & `src/skillsCommands.js` / `src/plugins.js` & `src/pluginsCommands.js` (+ `src/quickpick.js` only for new QuickPick button actions).
- **Settings / commands / UI strings:** `package.json` + `package.nls.json` & `package.nls.es.json` + `l10n/bundle.l10n.json` & `l10n/bundle.l10n.es.json`.
- **New domain (e.g. Rules):** `constants.js`, `workspaceState.js`, `src/<domain>.js`, `catalogInit.js`, `selectContext.js`, `extension.js`, plus manifest/l10n.
- **New runtime directory:** update `build-vsix.ps1` so it is packaged into the `.vsix`.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `chore:`). Do not commit automatically; propose a commit message at the end of changes.

# Changelog

## [2.1.0](https://github.com/ultimalien/agy-quickpick/compare/v2.0.0...v2.1.0) (2026-12-11)


### Features

* auto-migrate legacy catalog and automate initialization ([7015ccb](https://github.com/ultimalien/agy-quickpick/commit/7015ccbd43ec9aa7488c68a21de96752265aab1f))


### Bug Fixes

* open catalog folder directly in OS file explorer without selecting a file ([923858f](https://github.com/ultimalien/agy-quickpick/commit/923858fcade10fdb2c906610e70ada15ea0d2af5))
* open catalog folder with revealFileInOS for Windows and non-ASCII paths ([afdbfa7](https://github.com/ultimalien/agy-quickpick/commit/afdbfa78500d5e3c9926745c6c84815341fa106b))

## [2.0.0](https://github.com/ultimalien/agy-quickpick/compare/v1.7.1...v2.0.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* **Per-workspace profiles moved to IDE `workspaceState`**: Agy QuickPick no longer creates or reads `.agents/mcp_config.json` or `.agents/skills.json` inside your repositories. Only MCP and Skill IDs are stored internally in the IDE—preventing secrets/tokens and local paths from leaking into Git.
  * *Migration*: press `Ctrl+Alt+M` once per project to re-select your active MCPs and Skills. You can safely delete old `.agents/mcp_config.json` (and `.agents/skills.json` if created only by v1.x) from your repos.
* **Default catalog moved to IDE `globalStorageUri`**: the master catalog (`mcp_config.json` and `skills/`) now lives in the extension's IDE global storage by default instead of `~/agy-quickpick`, keeping your home folder clean. Use the new **`Agy QuickPick: Open Catalog Folder`** command to access it anytime.
  * *Migration*: if you already had a catalog in `~/agy-quickpick`, either set `agy-quickpick.catalogDir` to `~/agy-quickpick` in your IDE settings, or run **`Agy QuickPick: Open Catalog Folder`** and move your `mcp_config.json` and `skills/` there.

### Features

* add command to move skills between local workspace and catalog ([6f090e1](https://github.com/ultimalien/agy-quickpick/commit/6f090e1a8c7cbc53e097a696264ed54cdf010ef3))
* default catalog to extension globalStorageUri and add Open Catalog Folder command ([c1a9bd0](https://github.com/ultimalien/agy-quickpick/commit/c1a9bd020c95eef0334b08d84b6672bf172ed479))
* store per-workspace profiles in workspaceState instead of .agents files ([0b79014](https://github.com/ultimalien/agy-quickpick/commit/0b790148fef230bfb5cde869eaf1a408b259a5c7))

## [1.7.1](https://github.com/ultimalien/agy-quickpick/compare/v1.7.0...v1.7.1) (2026-12-11)


### Documentation

* add social preview image to README ([840bce7](https://github.com/ultimalien/agy-quickpick/commit/840bce7cda925547ba54a7116e8fb2d200dae15c))

## [1.7.0](https://github.com/ultimalien/agy-quickpick/compare/v1.6.0...v1.7.0) (2026-12-11)


### Features

* support automatic merging of new global MCPs into existing catalog ([8b1af5d](https://github.com/ultimalien/agy-quickpick/commit/8b1af5d328aaf7df823db6a9969395996ca6fbee))

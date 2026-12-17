# Changelog

## [2.3.0](https://github.com/ultimalien/agy-quickpick/compare/v2.2.1...v2.3.0) (2026-12-17)


### Features

* add plugin move commands ([b47c4b5](https://github.com/ultimalien/agy-quickpick/commit/b47c4b5d98119c5cc385ad0e426ac703fd3b269e))
* add plugins support for native marketplace and external catalog ([0ef7dd6](https://github.com/ultimalien/agy-quickpick/commit/0ef7dd66e81e5cf15222367cd9c0e2bab1863276))
* allow customizing the exact order of all QuickPick sections via sectionOrder array ([5fd9f9b](https://github.com/ultimalien/agy-quickpick/commit/5fd9f9b7966a64e60f0283647c2e2eca976e342b))
* standardize customizations terminology across UI ([1b98a5f](https://github.com/ultimalien/agy-quickpick/commit/1b98a5f5512624d6e5cdfbea42a8b7fdf55daf1f))

## [2.2.1](https://github.com/ultimalien/agy-quickpick/compare/v2.2.0...v2.2.1) (2026-12-16)


### Bug Fixes

* prevent duplicate skills during catalog migration and moves ([4b3a2a5](https://github.com/ultimalien/agy-quickpick/commit/4b3a2a5b939396e605ee67e21e04fd8e94280335))

## [2.2.0](https://github.com/ultimalien/agy-quickpick/compare/v2.1.0...v2.2.0) (2026-12-12)


### Features

* add QuickPick action buttons, item icons, and display settings ([d8683c6](https://github.com/ultimalien/agy-quickpick/commit/d8683c6c9ecacd8cdefee064faa4c2ad83bfffc1))


### Bug Fixes

* change default shortcut to Ctrl+K Q to avoid OS/AltGr conflicts ([ed85a6b](https://github.com/ultimalien/agy-quickpick/commit/ed85a6b707feb29053173f8e48c0ece3d89003fd))
* shorten QuickPick placeholders to prevent truncation ([49f9322](https://github.com/ultimalien/agy-quickpick/commit/49f9322cfa501c69f74d1907d0e4a798056c6b72))

## [2.1.0](https://github.com/ultimalien/agy-quickpick/compare/v2.0.0...v2.1.0) (2026-12-11)


### Features

* auto-migrate legacy catalog and automate initialization ([7015ccb](https://github.com/ultimalien/agy-quickpick/commit/7015ccbd43ec9aa7488c68a21de96752265aab1f))


### Bug Fixes

* open catalog folder directly in OS file explorer without selecting a file ([923858f](https://github.com/ultimalien/agy-quickpick/commit/923858fcade10fdb2c906610e70ada15ea0d2af5))
* open catalog folder with revealFileInOS for Windows and non-ASCII paths ([afdbfa7](https://github.com/ultimalien/agy-quickpick/commit/afdbfa78500d5e3c9926745c6c84815341fa106b))

## [2.0.0](https://github.com/ultimalien/agy-quickpick/compare/v1.7.1...v2.0.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* per-workspace profiles moved from `.agents/mcp_config.json` and `.agents/skills.json` to IDE `workspaceState`
* default master catalog moved from `~/agy-quickpick` to the extension's IDE `globalStorageUri`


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

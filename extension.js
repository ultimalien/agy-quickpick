'use strict';

const vscode = require('vscode');
const path = require('path');
const {
  CONFIG_SECTION,
  WORKSPACE_PROFILES_KEY,
  DEFAULT_SECTION_ORDER
} = require('./src/constants');
const {
  resolveFsPath,
  formatConfigPath,
  writeJsonIfChanged,
  writeJsonAtomicIfChanged,
  stripJsoncCommentsAndTrailingCommas,
  moveDirectory
} = require('./src/fsUtils');
const {
  setExtensionGlobalStoragePath,
  getExtensionSettings,
  getGlobalPaths,
  getWorkspacePath,
  getOpenWorkspacePaths
} = require('./src/vscodeUtils');
const {
  setExtensionWorkspaceState,
  normalizeWorkspaceKey,
  getWorkspaceProfile,
  setWorkspaceProfile
} = require('./src/workspaceState');
const { resolveSectionOrder } = require('./src/quickpick');
const {
  applyWorkspacePath,
  syncWorkspaceMcpsToGlobal,
  selectMcps
} = require('./src/mcps');
const {
  parseSkillFrontmatter,
  listSkillsInDir,
  listSkillEntryNames,
  isSkillsCatalogPath,
  buildNextSkillsConfig,
  syncWorkspaceSkillsToGlobal
} = require('./src/skills');
const {
  selectSkills,
  manageGlobalSkills,
  applyWorkspaceSkillMoves,
  manageWorkspaceSkills
} = require('./src/skillsCommands');
const {
  parsePluginManifest,
  listPluginsInDir,
  isPluginsCatalogPath,
  buildNextPluginsConfig,
  resolveInstalledPluginEnabled,
  buildNextAntigravityConfigWithPlugins,
  syncWorkspacePluginsToGlobal
} = require('./src/plugins');
const {
  selectPlugins,
  manageGlobalPlugins,
  applyWorkspacePluginMoves,
  manageWorkspacePlugins
} = require('./src/pluginsCommands');
const {
  copyCatalogIfTargetEmpty,
  initializeCatalogPaths,
  resolveCatalogRevealTarget,
  openCatalogFolder,
  runInitializeCatalog,
  syncCurrentWorkspace
} = require('./src/catalogInit');
const { selectContext } = require('./src/selectContext');

/**
 * Registra comandos y sincroniza automáticamente el perfil del workspace al iniciar, cambiar carpetas o enfocar la ventana.
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  setExtensionWorkspaceState(context.workspaceState);
  setExtensionGlobalStoragePath(
    context.globalStorageUri && context.globalStorageUri.fsPath
      ? context.globalStorageUri.fsPath
      : ''
  );

  const selectContextDisposable = vscode.commands.registerCommand(
    'agy-quickpick.selectContext',
    selectContext
  );
  const selectMcpsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.selectMcps',
    selectMcps
  );
  const selectSkillsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.selectSkills',
    selectSkills
  );
  const selectPluginsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.selectPlugins',
    selectPlugins
  );
  const manageGlobalSkillsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.manageGlobalSkills',
    manageGlobalSkills
  );
  const manageWorkspaceSkillsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.manageWorkspaceSkills',
    manageWorkspaceSkills
  );
  const manageGlobalPluginsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.manageGlobalPlugins',
    manageGlobalPlugins
  );
  const manageWorkspacePluginsDisposable = vscode.commands.registerCommand(
    'agy-quickpick.manageWorkspacePlugins',
    manageWorkspacePlugins
  );
  const syncDisposable = vscode.commands.registerCommand('agy-quickpick.syncMcps', async () => {
    await runInitializeCatalog({ interactive: false });
    await syncCurrentWorkspace({ notify: true });
  });
  const openCatalogDisposable = vscode.commands.registerCommand(
    'agy-quickpick.openCatalogFolder',
    openCatalogFolder
  );

  let lastCatalogPaths = null;
  try {
    const initialPaths = getGlobalPaths();
    lastCatalogPaths = {
      catalogDir: initialPaths.catalogDir,
      catalogPath: initialPaths.catalogPath,
      skillsCatalogDir: initialPaths.skillsCatalogDir,
      pluginsCatalogDir: initialPaths.pluginsCatalogDir
    };
  } catch {
    lastCatalogPaths = null;
  }

  const foldersDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    syncCurrentWorkspace({ notify: false }).catch((err) => {
      console.error('Agy QuickPick sync error (workspace folders):', err);
    });
  });

  const focusDisposable = vscode.window.onDidChangeWindowState((state) => {
    if (state && state.focused) {
      syncCurrentWorkspace({ notify: false }).catch((err) => {
        console.error('Agy QuickPick sync error (window focus):', err);
      });
    }
  });

  const configDisposable = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event && typeof event.affectsConfiguration === 'function' && event.affectsConfiguration(CONFIG_SECTION)) {
      (async () => {
        const catalogPathChanged =
          event.affectsConfiguration(`${CONFIG_SECTION}.catalogDir`) ||
          event.affectsConfiguration(`${CONFIG_SECTION}.mcpCatalogPath`) ||
          event.affectsConfiguration(`${CONFIG_SECTION}.skillsCatalogDir`) ||
          event.affectsConfiguration(`${CONFIG_SECTION}.pluginsCatalogDir`);
        const syncRelevantChanged =
          catalogPathChanged ||
          event.affectsConfiguration(`${CONFIG_SECTION}.globalConfigDir`) ||
          event.affectsConfiguration(`${CONFIG_SECTION}.projectConfigDir`) ||
          event.affectsConfiguration(`${CONFIG_SECTION}.pathFormat`);

        if (!syncRelevantChanged) {
          return;
        }

        if (catalogPathChanged) {
          const nextPaths = getGlobalPaths();
          if (lastCatalogPaths) {
            const [existingGlobalSkills, existingGlobalPlugins] = await Promise.all([
              listSkillEntryNames(nextPaths.globalSkillsDir),
              listSkillEntryNames(nextPaths.globalPluginsDir)
            ]);
            await copyCatalogIfTargetEmpty({
              sourceCatalogPath: lastCatalogPaths.catalogPath,
              sourceSkillsDir: lastCatalogPaths.skillsCatalogDir,
              sourcePluginsDir: lastCatalogPaths.pluginsCatalogDir,
              targetCatalogPath: nextPaths.catalogPath,
              targetSkillsDir: nextPaths.skillsCatalogDir,
              targetPluginsDir: nextPaths.pluginsCatalogDir,
              excludeSkillNames: existingGlobalSkills,
              excludePluginNames: existingGlobalPlugins
            });
          }
          await runInitializeCatalog({ interactive: false });
          lastCatalogPaths = {
            catalogDir: nextPaths.catalogDir,
            catalogPath: nextPaths.catalogPath,
            skillsCatalogDir: nextPaths.skillsCatalogDir,
            pluginsCatalogDir: nextPaths.pluginsCatalogDir
          };
        }

        await syncCurrentWorkspace({ notify: false });
      })().catch((err) => {
        console.error('Agy QuickPick sync error (configuration change):', err);
      });
    }
  });

  context.subscriptions.push(
    selectContextDisposable,
    selectMcpsDisposable,
    selectSkillsDisposable,
    selectPluginsDisposable,
    manageGlobalSkillsDisposable,
    manageWorkspaceSkillsDisposable,
    manageGlobalPluginsDisposable,
    manageWorkspacePluginsDisposable,
    syncDisposable,
    openCatalogDisposable,
    foldersDisposable,
    focusDisposable,
    configDisposable
  );

  (async () => {
    const initRes = await runInitializeCatalog({ interactive: false });
    const skipMcpSync = initRes.createdCatalogFile && initRes.importedMcpNames.length > 0;
    await syncCurrentWorkspace({ notify: false, skipMcpSync });
  })().catch((err) => {
    console.error('Agy QuickPick startup error:', err);
  });
}

function deactivate() {
  setExtensionWorkspaceState(null);
  setExtensionGlobalStoragePath('');
}

module.exports = {
  activate,
  deactivate,
  WORKSPACE_PROFILES_KEY,
  getExtensionSettings,
  getGlobalPaths,
  getWorkspacePath,
  getOpenWorkspacePaths,
  normalizeWorkspaceKey,
  getWorkspaceProfile,
  setWorkspaceProfile,
  resolveFsPath,
  formatConfigPath,
  copyCatalogIfTargetEmpty,
  initializeCatalogPaths,
  resolveCatalogRevealTarget,
  openCatalogFolder,
  applyWorkspacePath,
  writeJsonIfChanged,
  writeJsonAtomicIfChanged,
  stripJsoncCommentsAndTrailingCommas,
  parsePluginManifest,
  listPluginsInDir,
  isPluginsCatalogPath,
  buildNextPluginsConfig,
  resolveInstalledPluginEnabled,
  buildNextAntigravityConfigWithPlugins,
  syncWorkspacePluginsToGlobal,
  syncWorkspaceMcpsToGlobal,
  syncWorkspaceSkillsToGlobal,
  parseSkillFrontmatter,
  listSkillsInDir,
  isSkillsCatalogPath,
  buildNextSkillsConfig,
  moveDirectory,
  applyWorkspaceSkillMoves,
  manageWorkspaceSkills,
  applyWorkspacePluginMoves,
  manageGlobalPlugins,
  manageWorkspacePlugins,
  DEFAULT_SECTION_ORDER,
  resolveSectionOrder
};

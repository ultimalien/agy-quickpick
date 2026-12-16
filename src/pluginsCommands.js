'use strict';

const vscode = require('vscode');
const path = require('path');
const { DEFAULT_PATH_FORMAT, DEFAULT_PROJECT_CONFIG_DIR } = require('./constants');
const { resolveFsPath, moveDirectory } = require('./fsUtils');
const {
  t,
  getGlobalPaths,
  getWorkspacePath,
  getOpenWorkspacePaths,
  resolveWorkspaceFolder,
  reloadIdeWindow
} = require('./vscodeUtils');
const {
  getExtensionWorkspaceState,
  getWorkspaceProfile,
  setWorkspaceProfile
} = require('./workspaceState');
const { showMultiQuickPickWithButtons } = require('./quickpick');
const {
  listPluginsInDir,
  syncWorkspacePluginsToGlobal,
  loadPluginsState,
  savePluginsSelection
} = require('./plugins');

/**
 * Comando: selecciona plugins activos (instalados del Marketplace y del catálogo externo),
 * guarda el perfil en workspaceState y los sincroniza a config.json y plugins.json.
 */
async function selectPlugins() {
  const folder = await resolveWorkspaceFolder(t('Choose the workspace to configure Plugins'));
  if (!folder) {
    return;
  }

  const {
    globalPluginsDir,
    pluginsCatalogDir,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    pathFormat
  } = getGlobalPaths();
  const pluginsState = await loadPluginsState(
    folder,
    globalPluginsDir,
    pluginsCatalogDir,
    globalAntigravityConfigPath
  );

  if (pluginsState.items.length === 0) {
    vscode.window.showInformationMessage(
      t('No plugins found in {0} or {1}.', globalPluginsDir, pluginsCatalogDir)
    );
    return;
  }

  const selected = await showMultiQuickPickWithButtons(pluginsState.items, {
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Select Active Plugins'),
    placeHolder: t('Select active plugins')
  });

  if (selected === undefined) {
    return;
  }

  const selectedInstalled = selected
    .filter((item) => item.agyPluginSource === 'installed')
    .map((item) => item.agyId);
  const selectedCatalog = selected
    .filter((item) => item.agyPluginSource === 'catalog')
    .map((item) => item.agyId);
  const allSelectedIds = [...selectedInstalled, ...selectedCatalog].sort((a, b) =>
    a.localeCompare(b)
  );

  const { syncResult } = await savePluginsSelection(
    folder,
    selectedInstalled,
    selectedCatalog,
    pluginsState.installedPlugins.length > 0,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    globalPluginsDir,
    pluginsCatalogDir,
    { pathFormat }
  );

  if (syncResult.error) {
    vscode.window.showWarningMessage(
      t(
        'Workspace profile saved, but global sync failed due to invalid JSON in {0}.',
        syncResult.invalidPath
      )
    );
    if (syncResult.written) {
      await reloadIdeWindow();
    }
    return;
  }

  if (syncResult.written) {
    const summary =
      allSelectedIds.length === 0
        ? t('0 plugins')
        : t('{0} plugins ({1})', allSelectedIds.length, allSelectedIds.join(', '));
    vscode.window.showInformationMessage(t('Active for this workspace: {0}.', summary));
    await reloadIdeWindow();
    return;
  }

  if (allSelectedIds.length === 0) {
    vscode.window.showInformationMessage(
      t('Workspace profile saved; no plugins were active (no changes).')
    );
  } else {
    vscode.window.showInformationMessage(
      t(
        'Workspace profile saved; global plugins configuration was already up to date ({0} active plugins): {1}.',
        allSelectedIds.length,
        allSelectedIds.join(', ')
      )
    );
  }
}

/**
 * Comando auxiliar: mueve carpetas de plugins entre ~/.gemini/config/plugins (globales instalados)
 * y <catalogDir>/plugins (seleccionables por proyecto).
 */
async function manageGlobalPlugins() {
  const {
    globalPluginsDir,
    pluginsCatalogDir,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    pathFormat
  } = getGlobalPaths();
  const [globalRes, catalogRes] = await Promise.all([
    listPluginsInDir(globalPluginsDir),
    listPluginsInDir(pluginsCatalogDir)
  ]);

  const globalMap = new Map(globalRes.plugins.map((plugin) => [plugin.dirName, plugin]));
  const catalogMap = new Map(catalogRes.plugins.map((plugin) => [plugin.dirName, plugin]));

  /** @type {string[]} */
  const collisions = [];
  /** @type {Array<{ label: string, description: string, detail?: string, picked: boolean, dirName: string, wasGlobal: boolean }>} */
  const items = [];

  const allDirNames = Array.from(new Set([...globalMap.keys(), ...catalogMap.keys()])).sort((a, b) =>
    a.localeCompare(b)
  );

  for (const dirName of allDirNames) {
    const inGlobal = globalMap.has(dirName);
    const inCatalog = catalogMap.has(dirName);
    if (inGlobal && inCatalog) {
      collisions.push(dirName);
      continue;
    }
    const plugin = inGlobal ? globalMap.get(dirName) : catalogMap.get(dirName);
    if (!plugin) {
      continue;
    }
    items.push({
      label: `$(plug) ${plugin.name}`,
      description: inGlobal ? t('global (installed)') : t('catalog (per project)'),
      detail: plugin.description || undefined,
      picked: inGlobal,
      dirName,
      wasGlobal: inGlobal
    });
  }

  if (collisions.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Skipped duplicate plugins present in both global and catalog: {0}. Resolve them manually to avoid overwrites.',
        collisions.join(', ')
      )
    );
  }

  if (items.length === 0) {
    vscode.window.showInformationMessage(
      t('No movable plugins found in {0} or {1}.', globalPluginsDir, pluginsCatalogDir)
    );
    return;
  }

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Move Plugins Between Global and Catalog'),
    placeHolder: t('Checked = global · Unchecked = catalog')
  });

  if (selected === undefined) {
    return;
  }

  const selectedSet = new Set(selected.map((item) => item.dirName));
  const toGlobal = items.filter((item) => !item.wasGlobal && selectedSet.has(item.dirName));
  const toCatalog = items.filter((item) => item.wasGlobal && !selectedSet.has(item.dirName));

  if (toGlobal.length === 0 && toCatalog.length === 0) {
    vscode.window.showInformationMessage(t('No changes in plugin locations.'));
    return;
  }

  /** @type {string[]} */
  const movedToGlobal = [];
  /** @type {string[]} */
  const movedToCatalog = [];
  /** @type {string[]} */
  const errors = [];

  for (const item of toGlobal) {
    try {
      await moveDirectory(
        path.join(pluginsCatalogDir, item.dirName),
        path.join(globalPluginsDir, item.dirName)
      );
      movedToGlobal.push(item.dirName);
    } catch (err) {
      errors.push(`${item.dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  for (const item of toCatalog) {
    try {
      await moveDirectory(
        path.join(globalPluginsDir, item.dirName),
        path.join(pluginsCatalogDir, item.dirName)
      );
      movedToCatalog.push(item.dirName);
    } catch (err) {
      errors.push(`${item.dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  if (errors.length > 0) {
    vscode.window.showErrorMessage(
      t('Some plugins could not be moved: {0}', errors.join('; '))
    );
  }

  const summary = [];
  if (movedToGlobal.length > 0) {
    summary.push(t('to global ({0})', movedToGlobal.join(', ')));
  }
  if (movedToCatalog.length > 0) {
    summary.push(t('to catalog ({0})', movedToCatalog.join(', ')));
  }

  if (movedToGlobal.length > 0 || movedToCatalog.length > 0) {
    const movedGlobalSet = new Set(movedToGlobal);
    const workspaceState = getExtensionWorkspaceState();
    const workspacePaths = getOpenWorkspacePaths();

    for (const workspacePath of workspacePaths) {
      const currentProfile = getWorkspaceProfile(workspaceState, workspacePath);
      /** @type {{ plugins?: string[], installedPlugins?: string[] }} */
      const partialProfile = {};
      let profileNeedsUpdate = false;

      if (movedToGlobal.length > 0) {
        const filteredPlugins = currentProfile.plugins.filter((dirName) => !movedGlobalSet.has(dirName));
        if (filteredPlugins.length !== currentProfile.plugins.length) {
          partialProfile.plugins = filteredPlugins;
          profileNeedsUpdate = true;
        }
      }

      if (Array.isArray(currentProfile.installedPlugins)) {
        const nextInstalled = new Set(currentProfile.installedPlugins);
        for (const dirName of movedToCatalog) {
          nextInstalled.delete(dirName);
        }
        for (const dirName of movedToGlobal) {
          nextInstalled.add(dirName);
        }
        const nextInstalledArr = Array.from(nextInstalled);
        if (
          nextInstalledArr.length !== currentProfile.installedPlugins.length ||
          movedToGlobal.some((d) => !currentProfile.installedPlugins.includes(d)) ||
          movedToCatalog.some((d) => currentProfile.installedPlugins.includes(d))
        ) {
          partialProfile.installedPlugins = nextInstalledArr;
          profileNeedsUpdate = true;
        }
      }

      if (profileNeedsUpdate) {
        await setWorkspaceProfile(workspaceState, workspacePath, partialProfile);
      }
    }

    if (workspacePaths.length > 0) {
      await syncWorkspacePluginsToGlobal(
        workspacePaths,
        globalPluginsConfigPath,
        globalAntigravityConfigPath,
        globalPluginsDir,
        pluginsCatalogDir,
        { pathFormat, workspaceState }
      );
    }
  }

  if (summary.length > 0) {
    vscode.window.showInformationMessage(t('Plugins moved: {0}.', summary.join(' · ')));
    await reloadIdeWindow();
  }
}

/**
 * Mueve carpetas de plugins entre <workspace>/.agents/plugins y el catálogo de plugins,
 * actualizando el perfil de workspaceState y sincronizando ~/.gemini/config/plugins.json.
 * @param {{ folder: vscode.WorkspaceFolder | string, toWorkspace: string[], toCatalog: string[], workspacePluginsDir: string, pluginsCatalogDir: string, globalPluginsConfigPath: string, globalAntigravityConfigPath: string, globalPluginsDir: string, pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} params
 * @returns {Promise<{ movedToWorkspace: string[], movedToCatalog: string[], errors: string[], syncResult?: Awaited<ReturnType<typeof syncWorkspacePluginsToGlobal>> }>}
 */
async function applyWorkspacePluginMoves({
  folder,
  toWorkspace,
  toCatalog,
  workspacePluginsDir,
  pluginsCatalogDir,
  globalPluginsConfigPath,
  globalAntigravityConfigPath,
  globalPluginsDir,
  pathFormat = DEFAULT_PATH_FORMAT,
  workspaceState = getExtensionWorkspaceState()
}) {
  /** @type {string[]} */
  const movedToWorkspace = [];
  /** @type {string[]} */
  const movedToCatalog = [];
  /** @type {string[]} */
  const errors = [];

  for (const dirName of toWorkspace) {
    try {
      await moveDirectory(
        path.join(pluginsCatalogDir, dirName),
        path.join(workspacePluginsDir, dirName)
      );
      movedToWorkspace.push(dirName);
    } catch (err) {
      errors.push(`${dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  for (const dirName of toCatalog) {
    try {
      await moveDirectory(
        path.join(workspacePluginsDir, dirName),
        path.join(pluginsCatalogDir, dirName)
      );
      movedToCatalog.push(dirName);
    } catch (err) {
      errors.push(`${dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  let syncResult;
  if (movedToWorkspace.length > 0 || movedToCatalog.length > 0) {
    const currentProfile = getWorkspaceProfile(workspaceState, folder);
    const nextPlugins = new Set(currentProfile.plugins);
    for (const dirName of movedToWorkspace) {
      nextPlugins.delete(dirName);
    }
    for (const dirName of movedToCatalog) {
      nextPlugins.add(dirName);
    }
    await setWorkspaceProfile(workspaceState, folder, {
      plugins: Array.from(nextPlugins)
    });

    const syncPaths = getOpenWorkspacePaths(folder);
    syncResult = await syncWorkspacePluginsToGlobal(
      syncPaths,
      globalPluginsConfigPath,
      globalAntigravityConfigPath,
      globalPluginsDir,
      pluginsCatalogDir,
      { pathFormat, workspaceState }
    );
  }

  return { movedToWorkspace, movedToCatalog, errors, syncResult };
}

/**
 * Comando auxiliar: mueve carpetas de plugins entre <workspace>/.agents/plugins (locales al proyecto)
 * y <catalogDir>/plugins (catálogo reutilizable).
 */
async function manageWorkspacePlugins() {
  const folder = await resolveWorkspaceFolder(t('Choose the workspace to move plugins'));
  if (!folder) {
    return;
  }

  const {
    globalPluginsDir,
    pluginsCatalogDir,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    projectConfigDir,
    pathFormat
  } = getGlobalPaths();
  const workspacePath = getWorkspacePath(folder);
  const workspacePluginsDir = path.join(
    resolveFsPath(projectConfigDir || DEFAULT_PROJECT_CONFIG_DIR, workspacePath),
    'plugins'
  );

  const [workspaceRes, catalogRes, globalRes] = await Promise.all([
    listPluginsInDir(workspacePluginsDir),
    listPluginsInDir(pluginsCatalogDir),
    listPluginsInDir(globalPluginsDir)
  ]);

  const workspaceMap = new Map(workspaceRes.plugins.map((plugin) => [plugin.dirName, plugin]));
  const catalogMap = new Map(catalogRes.plugins.map((plugin) => [plugin.dirName, plugin]));
  const globalSet = new Set(
    globalRes.plugins.map((plugin) =>
      process.platform === 'win32' ? plugin.dirName.toLowerCase() : plugin.dirName
    )
  );

  /** @type {string[]} */
  const collisions = [];
  /** @type {string[]} */
  const globalCollisions = [];
  /** @type {Array<{ label: string, description: string, detail?: string, picked: boolean, dirName: string, wasWorkspace: boolean }>} */
  const items = [];

  const allDirNames = Array.from(
    new Set([...workspaceMap.keys(), ...catalogMap.keys()])
  ).sort((a, b) => a.localeCompare(b));

  for (const dirName of allDirNames) {
    const inWorkspace = workspaceMap.has(dirName);
    const inCatalog = catalogMap.has(dirName);
    if (inWorkspace && inCatalog) {
      collisions.push(dirName);
      continue;
    }
    const compareKey = process.platform === 'win32' ? dirName.toLowerCase() : dirName;
    if (inWorkspace && !inCatalog && globalSet.has(compareKey)) {
      globalCollisions.push(dirName);
      continue;
    }
    const plugin = inWorkspace ? workspaceMap.get(dirName) : catalogMap.get(dirName);
    if (!plugin) {
      continue;
    }
    items.push({
      label: `$(plug) ${plugin.name}`,
      description: inWorkspace ? t('workspace (local to project)') : t('catalog (per project)'),
      detail: plugin.description || undefined,
      picked: inWorkspace,
      dirName,
      wasWorkspace: inWorkspace
    });
  }

  if (collisions.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Skipped duplicate plugins present in both workspace and catalog: {0}. Resolve them manually to avoid overwrites.',
        collisions.join(', ')
      )
    );
  }

  if (globalCollisions.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Skipped workspace plugins that already exist in global: {0}. Resolve them manually to avoid duplicates.',
        globalCollisions.join(', ')
      )
    );
  }

  if (items.length === 0) {
    vscode.window.showInformationMessage(
      t('No movable plugins found in {0} or {1}.', workspacePluginsDir, pluginsCatalogDir)
    );
    return;
  }

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Move Plugins Between Workspace and Catalog'),
    placeHolder: t('Checked = workspace · Unchecked = catalog')
  });

  if (selected === undefined) {
    return;
  }

  const selectedSet = new Set(selected.map((item) => item.dirName));
  const toWorkspace = items
    .filter((item) => !item.wasWorkspace && selectedSet.has(item.dirName))
    .map((item) => item.dirName);
  const toCatalog = items
    .filter((item) => item.wasWorkspace && !selectedSet.has(item.dirName))
    .map((item) => item.dirName);

  if (toWorkspace.length === 0 && toCatalog.length === 0) {
    vscode.window.showInformationMessage(t('No changes in plugin locations.'));
    return;
  }

  const { movedToWorkspace, movedToCatalog, errors } = await applyWorkspacePluginMoves({
    folder,
    toWorkspace,
    toCatalog,
    workspacePluginsDir,
    pluginsCatalogDir,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    globalPluginsDir,
    pathFormat
  });

  if (errors.length > 0) {
    vscode.window.showErrorMessage(
      t('Some plugins could not be moved: {0}', errors.join('; '))
    );
  }

  const summary = [];
  if (movedToWorkspace.length > 0) {
    summary.push(t('to workspace ({0})', movedToWorkspace.join(', ')));
  }
  if (movedToCatalog.length > 0) {
    summary.push(t('to catalog ({0})', movedToCatalog.join(', ')));
  }

  if (summary.length > 0) {
    vscode.window.showInformationMessage(t('Plugins moved: {0}.', summary.join(' · ')));
    await reloadIdeWindow();
  }
}

module.exports = {
  selectPlugins,
  manageGlobalPlugins,
  applyWorkspacePluginMoves,
  manageWorkspacePlugins
};

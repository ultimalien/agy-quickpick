'use strict';

const vscode = require('vscode');
const fs = require('fs/promises');
const path = require('path');
const {
  CONFIG_SECTION,
  DEFAULT_PATH_FORMAT,
  PLUGIN_MANIFEST_CANDIDATES
} = require('./constants');
const {
  formatConfigPath,
  isPlainObject,
  readJsonFile,
  writeJsonIfChanged,
  writeJsonAtomicIfChanged,
  normalizeConfigPath,
  stripJsoncCommentsAndTrailingCommas
} = require('./fsUtils');
const {
  t,
  getGlobalPaths,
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

/**
 * Parsea un manifiesto plugin.json (soporta JSONC).
 * @param {string} content
 * @returns {{ name: string | null, displayName: string | null, description: string, disabled: boolean } | null}
 */
function parsePluginManifest(content) {
  if (typeof content !== 'string') {
    return null;
  }
  try {
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(content));
    if (!isPlainObject(parsed)) {
      return null;
    }
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null,
      displayName:
        typeof parsed.displayName === 'string' && parsed.displayName.trim()
          ? parsed.displayName.trim()
          : null,
      description:
        typeof parsed.description === 'string' ? parsed.description.trim() : '',
      disabled: parsed.disabled === true
    };
  } catch {
    return null;
  }
}

/**
 * Escanea un directorio de plugins (un nivel de profundidad) buscando subcarpetas con plugin.json.
 * @param {string} dirPath
 * @returns {Promise<{ exists: boolean, plugins: Array<{ dirName: string, name: string, manifestName: string, description: string, defaultDisabled: boolean, pluginPath: string, manifestPath: string }> }>}
 */
async function listPluginsInDir(dirPath) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, plugins: [] };
    }
    throw err;
  }

  /** @type {Array<{ dirName: string, name: string, manifestName: string, description: string, defaultDisabled: boolean, pluginPath: string, manifestPath: string }>} */
  const plugins = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const pluginPath = path.join(dirPath, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        const stats = await fs.stat(pluginPath);
        isDir = stats.isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      continue;
    }

    let manifestPath = null;
    let rawManifest = null;
    for (const relCandidate of PLUGIN_MANIFEST_CANDIDATES) {
      const candidatePath = path.join(pluginPath, relCandidate);
      try {
        rawManifest = await fs.readFile(candidatePath, 'utf8');
        manifestPath = candidatePath;
        break;
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          continue;
        }
        throw err;
      }
    }

    if (!manifestPath || rawManifest === null) {
      continue;
    }

    const parsed = parsePluginManifest(rawManifest);
    const manifestName = (parsed && parsed.name) || entry.name;
    const displayName = (parsed && parsed.displayName) || manifestName;
    plugins.push({
      dirName: entry.name,
      name: displayName,
      manifestName,
      description: (parsed && parsed.description) || '',
      defaultDisabled: Boolean(parsed && parsed.disabled),
      pluginPath,
      manifestPath
    });
  }

  plugins.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return { exists: true, plugins };
}

/**
 * Determina si una ruta de entrada en plugins.json apunta al directorio del catálogo de plugins.
 * @param {any} entryPath
 * @param {string} pluginsCatalogDir
 * @returns {boolean}
 */
function isPluginsCatalogPath(entryPath, pluginsCatalogDir) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) {
    return false;
  }
  return normalizeConfigPath(entryPath) === normalizeConfigPath(pluginsCatalogDir);
}

/**
 * Construye el siguiente objeto para ~/.gemini/config/plugins.json preservando inherits y otros entries.
 * @param {any} existingData
 * @param {string[]} selectedDirNames
 * @param {string} pluginsCatalogDir
 * @param {'posix' | 'native'} [pathFormat]
 * @returns {Record<string, any>}
 */
function buildNextPluginsConfig(
  existingData,
  selectedDirNames,
  pluginsCatalogDir,
  pathFormat = DEFAULT_PATH_FORMAT
) {
  /** @type {Record<string, any>} */
  const nextConfig = isPlainObject(existingData) ? { ...existingData } : {};
  const existingEntries = Array.isArray(nextConfig.entries) ? nextConfig.entries : [];

  const preservedEntries = existingEntries.filter(
    (entry) => !(isPlainObject(entry) && isPluginsCatalogPath(entry.path, pluginsCatalogDir))
  );

  const uniqueSorted = Array.from(new Set(selectedDirNames)).sort((a, b) => a.localeCompare(b));
  if (uniqueSorted.length > 0) {
    preservedEntries.push({
      path: formatConfigPath(pluginsCatalogDir, pathFormat),
      include_only: uniqueSorted
    });
  }

  nextConfig.entries = preservedEntries;
  return nextConfig;
}

/**
 * Determina si un plugin instalado en ~/.gemini/config/plugins/ está habilitado según config.json y plugin.json.
 * @param {{ dirName: string, defaultDisabled: boolean }} plugin
 * @param {any} antigravityConfigData
 * @returns {boolean}
 */
function resolveInstalledPluginEnabled(plugin, antigravityConfigData) {
  if (
    isPlainObject(antigravityConfigData) &&
    isPlainObject(antigravityConfigData.plugins) &&
    isPlainObject(antigravityConfigData.plugins[plugin.dirName]) &&
    typeof antigravityConfigData.plugins[plugin.dirName].enabled === 'boolean'
  ) {
    return antigravityConfigData.plugins[plugin.dirName].enabled;
  }
  return !plugin.defaultDisabled;
}

/**
 * Construye el siguiente objeto para ~/.gemini/config/config.json actualizando únicamente
 * plugins.<dir>.enabled para los plugins instalados descubiertos en globalPluginsDir,
 * preservando el resto de config.json (userSettings, permisos, plugins built-in, etc.).
 * @param {any} existingData
 * @param {Array<{ dirName: string, defaultDisabled: boolean }>} installedPlugins
 * @param {Set<string>} enabledDirNamesSet
 * @returns {{ nextConfig: Record<string, any>, changed: boolean }}
 */
function buildNextAntigravityConfigWithPlugins(
  existingData,
  installedPlugins,
  enabledDirNamesSet
) {
  /** @type {Record<string, any>} */
  const nextConfig = isPlainObject(existingData) ? { ...existingData } : {};
  const existingPluginsMap = isPlainObject(nextConfig.plugins) ? nextConfig.plugins : {};
  /** @type {Record<string, any>} */
  const nextPluginsMap = { ...existingPluginsMap };
  let changed = false;

  for (const plugin of installedPlugins) {
    const desiredEnabled = enabledDirNamesSet.has(plugin.dirName);
    const currentEffective = resolveInstalledPluginEnabled(plugin, existingData);
    const existingEntry = isPlainObject(existingPluginsMap[plugin.dirName])
      ? existingPluginsMap[plugin.dirName]
      : null;

    if (currentEffective === desiredEnabled && existingEntry && typeof existingEntry.enabled === 'boolean') {
      continue;
    }

    if (currentEffective !== desiredEnabled) {
      nextPluginsMap[plugin.dirName] = {
        ...(existingEntry || {}),
        enabled: desiredEnabled
      };
      changed = true;
    }
  }

  if (changed) {
    nextConfig.plugins = nextPluginsMap;
  }

  return { nextConfig, changed };
}

/**
 * Sincroniza los plugins seleccionados en workspaceState hacia ~/.gemini/config/plugins.json
 * (plugins del catálogo) y, cuando el workspace haya configurado plugins instalados,
 * hacia ~/.gemini/config/config.json (plugins del Marketplace / ~/.gemini/config/plugins/).
 * @param {string[]} workspacePaths
 * @param {string} globalPluginsConfigPath
 * @param {string} globalAntigravityConfigPath
 * @param {string} globalPluginsDir
 * @param {string} pluginsCatalogDir
 * @param {{ pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} [options]
 */
async function syncWorkspacePluginsToGlobal(
  workspacePaths,
  globalPluginsConfigPath,
  globalAntigravityConfigPath,
  globalPluginsDir,
  pluginsCatalogDir,
  options = {}
) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) {
    return {
      synced: false,
      written: false,
      catalogWritten: false,
      configWritten: false,
      catalogPluginNames: [],
      installedPluginNames: [],
      pluginNames: [],
      reason: 'no-workspace'
    };
  }

  const pathFormat = options.pathFormat || DEFAULT_PATH_FORMAT;
  const workspaceState = options.workspaceState || getExtensionWorkspaceState();

  const [installedRes, catalogRes, globalPluginsJsonRes, antigravityConfigRes] = await Promise.all([
    listPluginsInDir(globalPluginsDir),
    listPluginsInDir(pluginsCatalogDir),
    readJsonFile(globalPluginsConfigPath),
    readJsonFile(globalAntigravityConfigPath)
  ]);

  const installedDirSet = new Set(installedRes.plugins.map((p) => p.dirName));
  const catalogAvailableSet = new Set(
    catalogRes.plugins.filter((p) => !installedDirSet.has(p.dirName)).map((p) => p.dirName)
  );

  /** @type {Set<string>} */
  const mergedCatalogPlugins = new Set();
  /** @type {Set<string>} */
  const mergedInstalledPlugins = new Set();
  let anyWorkspaceManagesInstalled = false;

  for (const rawWorkspacePath of workspacePaths) {
    const profile = getWorkspaceProfile(workspaceState, rawWorkspacePath);
    for (const dirName of profile.plugins) {
      if (!catalogRes.exists || catalogAvailableSet.has(dirName)) {
        mergedCatalogPlugins.add(dirName);
      }
    }
    if (Array.isArray(profile.installedPlugins)) {
      anyWorkspaceManagesInstalled = true;
      for (const dirName of profile.installedPlugins) {
        if (installedDirSet.has(dirName)) {
          mergedInstalledPlugins.add(dirName);
        }
      }
    }
  }

  const sortedCatalogPlugins = Array.from(mergedCatalogPlugins).sort((a, b) => a.localeCompare(b));
  let catalogWritten = false;

  if (globalPluginsJsonRes.error) {
    return {
      synced: false,
      written: false,
      catalogWritten: false,
      configWritten: false,
      catalogPluginNames: [],
      installedPluginNames: [],
      pluginNames: [],
      error: globalPluginsJsonRes.error,
      invalidPath: globalPluginsConfigPath
    };
  }

  const existingPluginsJsonData = globalPluginsJsonRes.exists ? globalPluginsJsonRes.data : null;
  const hadCatalogEntry =
    isPlainObject(existingPluginsJsonData) &&
    Array.isArray(existingPluginsJsonData.entries) &&
    existingPluginsJsonData.entries.some(
      (entry) => isPlainObject(entry) && isPluginsCatalogPath(entry.path, pluginsCatalogDir)
    );

  if (sortedCatalogPlugins.length > 0 || hadCatalogEntry) {
    const nextPluginsJson = buildNextPluginsConfig(
      existingPluginsJsonData,
      sortedCatalogPlugins,
      pluginsCatalogDir,
      pathFormat
    );
    catalogWritten = await writeJsonIfChanged(globalPluginsConfigPath, nextPluginsJson);
  }

  let configWritten = false;
  /** @type {string[]} */
  let activeInstalledPlugins = [];

  if (anyWorkspaceManagesInstalled && installedRes.plugins.length > 0) {
    if (antigravityConfigRes.error) {
      return {
        synced: false,
        written: catalogWritten,
        catalogWritten,
        configWritten: false,
        catalogPluginNames: sortedCatalogPlugins,
        installedPluginNames: [],
        pluginNames: sortedCatalogPlugins,
        error: antigravityConfigRes.error,
        invalidPath: globalAntigravityConfigPath
      };
    }

    const existingAntigravityConfig = antigravityConfigRes.exists ? antigravityConfigRes.data : {};
    const { nextConfig, changed } = buildNextAntigravityConfigWithPlugins(
      existingAntigravityConfig,
      installedRes.plugins,
      mergedInstalledPlugins
    );

    if (changed) {
      configWritten = await writeJsonAtomicIfChanged(globalAntigravityConfigPath, nextConfig);
    }
    activeInstalledPlugins = Array.from(mergedInstalledPlugins).sort((a, b) => a.localeCompare(b));
  } else if (!antigravityConfigRes.error) {
    activeInstalledPlugins = installedRes.plugins
      .filter((plugin) => resolveInstalledPluginEnabled(plugin, antigravityConfigRes.data))
      .map((plugin) => plugin.dirName);
  }

  const allActivePlugins = Array.from(
    new Set([...activeInstalledPlugins, ...sortedCatalogPlugins])
  ).sort((a, b) => a.localeCompare(b));

  return {
    synced: true,
    written: catalogWritten || configWritten,
    catalogWritten,
    configWritten,
    catalogPluginNames: sortedCatalogPlugins,
    installedPluginNames: activeInstalledPlugins,
    pluginNames: allActivePlugins
  };
}

/**
 * Carga el estado de plugins combinando los instalados en ~/.gemini/config/plugins/ (Marketplace / globales)
 * y los del catálogo externo (<catalogDir>/plugins/).
 * Si un dirName existe en ambos, el instalado tiene prioridad.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string} globalPluginsDir
 * @param {string} pluginsCatalogDir
 * @param {string} globalAntigravityConfigPath
 * @param {vscode.Memento | null} [workspaceState]
 */
async function loadPluginsState(
  folder,
  globalPluginsDir,
  pluginsCatalogDir,
  globalAntigravityConfigPath,
  workspaceState = getExtensionWorkspaceState()
) {
  const [installedRes, catalogRes, antigravityConfigRes] = await Promise.all([
    listPluginsInDir(globalPluginsDir),
    listPluginsInDir(pluginsCatalogDir),
    readJsonFile(globalAntigravityConfigPath)
  ]);

  const profile = getWorkspaceProfile(workspaceState, folder);
  const activeCatalogSet = new Set(profile.plugins);
  const managedInstalledSet = Array.isArray(profile.installedPlugins)
    ? new Set(profile.installedPlugins)
    : null;
  const antigravityConfigData =
    antigravityConfigRes.exists && !antigravityConfigRes.error ? antigravityConfigRes.data : null;

  const pluginOpenManifestButton = {
    iconPath: new vscode.ThemeIcon('go-to-file'),
    tooltip: t('Open plugin.json'),
    agyAction: 'open-plugin-manifest'
  };
  const pluginOpenFolderButton = {
    iconPath: new vscode.ThemeIcon('folder-opened'),
    tooltip: t('Open plugin folder'),
    agyAction: 'open-plugin-folder'
  };

  const showSkillDescriptions = Boolean(
    vscode.workspace.getConfiguration(CONFIG_SECTION).get('showSkillDescriptions', false)
  );

  const installedDirSet = new Set(installedRes.plugins.map((p) => p.dirName));
  /** @type {Array<{ plugin: any, source: 'installed' | 'catalog', picked: boolean }>} */
  const combined = [];

  for (const plugin of installedRes.plugins) {
    const picked = managedInstalledSet
      ? managedInstalledSet.has(plugin.dirName)
      : resolveInstalledPluginEnabled(plugin, antigravityConfigData);
    combined.push({ plugin, source: 'installed', picked });
  }

  for (const plugin of catalogRes.plugins) {
    if (installedDirSet.has(plugin.dirName)) {
      continue;
    }
    combined.push({
      plugin,
      source: 'catalog',
      picked: activeCatalogSet.has(plugin.dirName)
    });
  }

  combined.sort((a, b) => a.plugin.name.localeCompare(b.plugin.name));

  const items = combined.map(({ plugin, source, picked }) => {
    const sourceTag = source === 'installed' ? t('installed') : t('catalog');
    const descParts = [sourceTag];
    if (plugin.name !== plugin.dirName) {
      descParts.push(plugin.dirName);
    }
    if (plugin.description) {
      descParts.push(plugin.description);
    }
    const fullDescription = descParts.join(' · ');
    const compactDescription = sourceTag;

    return {
      label: `$(plug) ${plugin.name}`,
      description: showSkillDescriptions ? fullDescription : compactDescription,
      picked,
      buttons: [pluginOpenManifestButton, pluginOpenFolderButton],
      agyType: 'plugin',
      agyId: plugin.dirName,
      agyPluginSource: source,
      agyDescription: fullDescription,
      agyCompactDescription: compactDescription,
      agyPluginDir: plugin.pluginPath,
      agyManifestPath: plugin.manifestPath
    };
  });

  return {
    ok: true,
    installedPlugins: installedRes.plugins,
    catalogPlugins: catalogRes.plugins.filter((p) => !installedDirSet.has(p.dirName)),
    items
  };
}

/**
 * Guarda la selección de plugins (instalados y del catálogo) en workspaceState y los sincroniza al global.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string[]} selectedInstalledDirNames
 * @param {string[]} selectedCatalogDirNames
 * @param {boolean} hasInstalledPlugins
 * @param {string} globalPluginsConfigPath
 * @param {string} globalAntigravityConfigPath
 * @param {string} globalPluginsDir
 * @param {string} pluginsCatalogDir
 * @param {{ pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} [options]
 */
async function savePluginsSelection(
  folder,
  selectedInstalledDirNames,
  selectedCatalogDirNames,
  hasInstalledPlugins,
  globalPluginsConfigPath,
  globalAntigravityConfigPath,
  globalPluginsDir,
  pluginsCatalogDir,
  options = {}
) {
  const pathFormat = options.pathFormat || DEFAULT_PATH_FORMAT;
  const workspaceState = options.workspaceState || getExtensionWorkspaceState();
  /** @type {{ plugins: string[], installedPlugins?: string[] }} */
  const partialProfile = {
    plugins: selectedCatalogDirNames
  };
  if (hasInstalledPlugins) {
    partialProfile.installedPlugins = selectedInstalledDirNames;
  }

  const { changed: profileChanged } = await setWorkspaceProfile(
    workspaceState,
    folder,
    partialProfile
  );

  const syncPaths = getOpenWorkspacePaths(folder);
  const syncResult = await syncWorkspacePluginsToGlobal(
    syncPaths,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    globalPluginsDir,
    pluginsCatalogDir,
    { pathFormat, workspaceState }
  );

  return { profileChanged, syncResult };
}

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

module.exports = {
  parsePluginManifest,
  listPluginsInDir,
  isPluginsCatalogPath,
  buildNextPluginsConfig,
  resolveInstalledPluginEnabled,
  buildNextAntigravityConfigWithPlugins,
  syncWorkspacePluginsToGlobal,
  loadPluginsState,
  savePluginsSelection,
  selectPlugins
};

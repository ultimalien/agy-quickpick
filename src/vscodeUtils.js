'use strict';

const vscode = require('vscode');
const path = require('path');
const { spawn } = require('child_process');
const {
  CONFIG_SECTION,
  DEFAULT_GLOBAL_CONFIG_DIR,
  DEFAULT_PROJECT_CONFIG_DIR,
  DEFAULT_PATH_FORMAT
} = require('./constants');
const { resolveFsPath, formatConfigPath } = require('./fsUtils');

/** @type {string} */
let extensionGlobalStoragePath = '';

/**
 * @returns {string}
 */
function getExtensionGlobalStoragePath() {
  return extensionGlobalStoragePath;
}

/**
 * @param {string} storagePath
 */
function setExtensionGlobalStoragePath(storagePath) {
  extensionGlobalStoragePath = storagePath || '';
}

/**
 * Localiza un mensaje usando vscode.l10n.t (con fallback seguro si l10n no está disponible).
 * @param {string} message
 * @param {...(string | number | boolean)} args
 * @returns {string}
 */
function t(message, ...args) {
  if (vscode && vscode.l10n && typeof vscode.l10n.t === 'function') {
    return vscode.l10n.t(message, ...args);
  }
  return message.replace(/\{(\d+)\}/g, (match, index) => {
    const idx = Number(index);
    return idx < args.length ? String(args[idx]) : match;
  });
}

/**
 * Lee las preferencias de rutas desde la configuración de VS Code (con overrides opcionales).
 * @param {Partial<{ catalogDir: string, mcpCatalogPath: string, skillsCatalogDir: string, pluginsCatalogDir: string, globalConfigDir: string, projectConfigDir: string, pathFormat: 'posix' | 'native' }>} [overrides]
 * @returns {{ catalogDir: string, mcpCatalogPath: string, skillsCatalogDir: string, pluginsCatalogDir: string, globalConfigDir: string, projectConfigDir: string, pathFormat: 'posix' | 'native' }}
 */
function getExtensionSettings(overrides = {}) {
  const cfg =
    vscode && vscode.workspace && typeof vscode.workspace.getConfiguration === 'function'
      ? vscode.workspace.getConfiguration(CONFIG_SECTION)
      : null;

  const readString = (key, fallback) => {
    if (typeof overrides[key] === 'string') {
      return overrides[key].trim();
    }
    const val = cfg ? cfg.get(key) : undefined;
    return typeof val === 'string' ? val.trim() : fallback;
  };

  const rawFormat = readString('pathFormat', DEFAULT_PATH_FORMAT).toLowerCase();
  const pathFormat = rawFormat === 'native' ? 'native' : 'posix';

  return {
    catalogDir: readString('catalogDir', ''),
    mcpCatalogPath: readString('mcpCatalogPath', ''),
    skillsCatalogDir: readString('skillsCatalogDir', ''),
    pluginsCatalogDir: readString('pluginsCatalogDir', ''),
    globalConfigDir: readString('globalConfigDir', DEFAULT_GLOBAL_CONFIG_DIR) || DEFAULT_GLOBAL_CONFIG_DIR,
    projectConfigDir: readString('projectConfigDir', DEFAULT_PROJECT_CONFIG_DIR) || DEFAULT_PROJECT_CONFIG_DIR,
    pathFormat
  };
}

/**
 * Extrae y normaliza la ruta del sistema de archivos de un WorkspaceFolder o string.
 * @param {vscode.WorkspaceFolder | string} folderOrPath
 * @returns {string}
 */
function getWorkspacePath(folderOrPath) {
  const raw =
    typeof folderOrPath === 'string'
      ? folderOrPath
      : folderOrPath && folderOrPath.uri && folderOrPath.uri.fsPath
        ? folderOrPath.uri.fsPath
        : '';
  return resolveFsPath(raw);
}

/**
 * Devuelve las rutas normalizadas de los workspaces abiertos (con fallback opcional).
 * @param {vscode.WorkspaceFolder | string} [fallbackFolder]
 * @returns {string[]}
 */
function getOpenWorkspacePaths(fallbackFolder) {
  const folders = vscode && vscode.workspace ? vscode.workspace.workspaceFolders : undefined;
  if (Array.isArray(folders) && folders.length > 0) {
    return folders.map((folder) => getWorkspacePath(folder));
  }
  if (fallbackFolder) {
    return [getWorkspacePath(fallbackFolder)];
  }
  return [];
}

/**
 * Devuelve las rutas globales de catálogos y configuración activa según la configuración parametrizada.
 * Si catalogDir está vacío, usa context.globalStorageUri.
 * @param {Partial<{ catalogDir: string, mcpCatalogPath: string, skillsCatalogDir: string, pluginsCatalogDir: string, globalConfigDir: string, projectConfigDir: string, pathFormat: 'posix' | 'native', globalStoragePath: string }>} [overrides]
 * @returns {{ catalogDir: string, catalogPath: string, globalConfigDir: string, globalConfigPath: string, skillsCatalogDir: string, globalSkillsDir: string, globalSkillsConfigPath: string, pluginsCatalogDir: string, globalPluginsDir: string, globalPluginsConfigPath: string, globalAntigravityConfigPath: string, projectConfigDir: string, pathFormat: 'posix' | 'native' }}
 */
function getGlobalPaths(overrides) {
  const settings = getExtensionSettings(overrides);
  const rawStoragePath =
    overrides && typeof overrides.globalStoragePath === 'string' && overrides.globalStoragePath.trim()
      ? overrides.globalStoragePath.trim()
      : extensionGlobalStoragePath;
  const effectiveCatalogDir = settings.catalogDir || rawStoragePath;
  if (!effectiveCatalogDir) {
    throw new Error('Catalog directory is not configured and extension globalStorageUri is unavailable.');
  }
  const catalogDir = resolveFsPath(effectiveCatalogDir);
  const globalConfigDir = resolveFsPath(settings.globalConfigDir);
  const catalogPath = settings.mcpCatalogPath
    ? resolveFsPath(settings.mcpCatalogPath, catalogDir)
    : path.join(catalogDir, 'mcp_config.json');
  const skillsCatalogDir = settings.skillsCatalogDir
    ? resolveFsPath(settings.skillsCatalogDir, catalogDir)
    : path.join(catalogDir, 'skills');
  const pluginsCatalogDir = settings.pluginsCatalogDir
    ? resolveFsPath(settings.pluginsCatalogDir, catalogDir)
    : path.join(catalogDir, 'plugins');

  return {
    catalogDir,
    catalogPath,
    globalConfigDir,
    globalConfigPath: path.join(globalConfigDir, 'mcp_config.json'),
    skillsCatalogDir,
    globalSkillsDir: path.join(globalConfigDir, 'skills'),
    globalSkillsConfigPath: path.join(globalConfigDir, 'skills.json'),
    pluginsCatalogDir,
    globalPluginsDir: path.join(globalConfigDir, 'plugins'),
    globalPluginsConfigPath: path.join(globalConfigDir, 'plugins.json'),
    globalAntigravityConfigPath: path.join(globalConfigDir, 'config.json'),
    projectConfigDir: settings.projectConfigDir,
    pathFormat: settings.pathFormat
  };
}

/**
 * Obtiene la carpeta del proyecto abierta (o pide elegir si hay varias).
 * @param {string} [placeHolder]
 * @returns {Promise<vscode.WorkspaceFolder | undefined>}
 */
async function resolveWorkspaceFolder(placeHolder = t('Select the workspace to configure')) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showWarningMessage(t('No project folder is currently open.'));
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  const { pathFormat } = getGlobalPaths();
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: formatConfigPath(getWorkspacePath(folder), pathFormat),
      folder
    })),
    {
      title: t('Agy QuickPick: Select Project Folder'),
      placeHolder
    }
  );
  return picked ? picked.folder : undefined;
}

/**
 * Recarga la vista web del IDE para que Antigravity aplique la configuración actualizada.
 * @returns {Promise<void>}
 */
async function reloadIdeWindow() {
  await vscode.commands.executeCommand('workbench.action.webview.reloadWebviewAction');
}

/**
 * Abre un directorio directamente en el explorador nativo del sistema operativo sin seleccionar ningún archivo.
 * @param {string} dirPath
 * @returns {Promise<boolean>}
 */
function openDirectoryInOs(dirPath) {
  return new Promise((resolve) => {
    const command =
      process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin'
          ? 'open'
          : 'xdg-open';
    try {
      const child = spawn(command, [dirPath], {
        detached: true,
        stdio: 'ignore'
      });
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      child.once('error', () => finish(false));
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
    } catch {
      resolve(false);
    }
  });
}

module.exports = {
  t,
  getExtensionGlobalStoragePath,
  setExtensionGlobalStoragePath,
  getExtensionSettings,
  getWorkspacePath,
  getOpenWorkspacePaths,
  getGlobalPaths,
  resolveWorkspaceFolder,
  reloadIdeWindow,
  openDirectoryInOs
};

'use strict';

const vscode = require('vscode');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const CONFIG_SECTION = 'agy-quickpick';
const WORKSPACE_PROFILES_KEY = 'agy-quickpick.workspaceProfiles';
const DEFAULT_GLOBAL_CONFIG_DIR = '~/.gemini/config';
const DEFAULT_PROJECT_CONFIG_DIR = '.agents';
const DEFAULT_PATH_FORMAT = 'posix';
const WORKSPACE_TOKEN = '${workspaceFolder}';
const USER_HOME_TOKEN = '${userHome}';
const DIR_RESTRICTION_FLAGS = new Set([
  '--allow-dir',
  '--allowed-dir',
  '--allowed-dirs',
  '--root-dir',
  '--workspace-dir'
]);

/** @type {vscode.Memento | null} */
let extensionWorkspaceState = null;
/** @type {string} */
let extensionGlobalStoragePath = '';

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
 * Expande ~ y ${userHome} al directorio home del usuario.
 * @param {string} rawPath
 * @returns {string}
 */
function expandHomeTokens(rawPath) {
  const homeDir = os.homedir();
  const trimmed = rawPath.trim();
  if (trimmed === '~') {
    return homeDir;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  if (trimmed.includes(USER_HOME_TOKEN)) {
    return trimmed.split(USER_HOME_TOKEN).join(homeDir);
  }
  return trimmed;
}

/**
 * Normaliza la letra de unidad a mayúscula en Windows (ej. c:\ -> C:\).
 * @param {string} filePath
 * @returns {string}
 */
function normalizeDriveLetter(filePath) {
  if (process.platform === 'win32' && /^[a-z]:/.test(filePath)) {
    return filePath[0].toUpperCase() + filePath.slice(1);
  }
  return filePath;
}

/**
 * Resuelve una ruta del sistema de archivos expandiendo home tokens y normalizando la unidad.
 * @param {string} rawPath
 * @param {string} [baseDir]
 * @returns {string}
 */
function resolveFsPath(rawPath, baseDir = os.homedir()) {
  const expanded = expandHomeTokens(rawPath);
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseDir, expanded);
  return normalizeDriveLetter(resolved);
}

/**
 * Formatea una ruta según el estándar configurado ('posix' o 'native') para escribirla en JSON.
 * @param {string} rawPath
 * @param {'posix' | 'native'} [pathFormat]
 * @returns {string}
 */
function formatConfigPath(rawPath, pathFormat = DEFAULT_PATH_FORMAT) {
  const resolved = resolveFsPath(rawPath);
  const formatted = pathFormat === 'native' ? resolved : resolved.replace(/\\/g, '/');
  if (/^[A-Za-z]:[\\/]$/.test(formatted) || formatted === '/' || formatted === '\\') {
    return formatted;
  }
  return formatted.replace(/[\\/]+$/, '');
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
 * Normaliza la clave de almacenamiento de un workspace para usarla en context.workspaceState.
 * @param {vscode.WorkspaceFolder | string} folderOrPath
 * @returns {string}
 */
function normalizeWorkspaceKey(folderOrPath) {
  const formatted = formatConfigPath(getWorkspacePath(folderOrPath), 'posix');
  return process.platform === 'win32' ? formatted.toLowerCase() : formatted;
}

/**
 * Normaliza una lista de IDs (strings no vacíos, únicos y ordenados).
 * @param {any} value
 * @returns {string[]}
 */
function sanitizeIdList(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const unique = new Set();
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) {
        unique.add(trimmed);
      }
    }
  }
  return Array.from(unique).sort((a, b) => a.localeCompare(b));
}

/**
 * Obtiene el perfil guardado (IDs de MCPs, Skills y Plugins) para un workspace desde workspaceState.
 * installedPlugins es null cuando el workspace aún no ha configurado plugins instalados en ~/.gemini/config/plugins,
 * evitando sobrescribir el estado actual de config.json hasta que el usuario confirme una selección.
 * @param {vscode.Memento | null | undefined} workspaceState
 * @param {vscode.WorkspaceFolder | string} folderOrPath
 * @returns {{ mcps: string[], skills: string[], plugins: string[], installedPlugins: string[] | null }}
 */
function getWorkspaceProfile(workspaceState, folderOrPath) {
  const state = workspaceState || extensionWorkspaceState;
  if (!state || typeof state.get !== 'function') {
    return { mcps: [], skills: [], plugins: [], installedPlugins: null };
  }
  const profiles = state.get(WORKSPACE_PROFILES_KEY);
  if (!isPlainObject(profiles)) {
    return { mcps: [], skills: [], plugins: [], installedPlugins: null };
  }
  const key = normalizeWorkspaceKey(folderOrPath);
  const entry = profiles[key];
  if (!isPlainObject(entry)) {
    return { mcps: [], skills: [], plugins: [], installedPlugins: null };
  }
  return {
    mcps: sanitizeIdList(entry.mcps),
    skills: sanitizeIdList(entry.skills),
    plugins: sanitizeIdList(entry.plugins),
    installedPlugins: Array.isArray(entry.installedPlugins)
      ? sanitizeIdList(entry.installedPlugins)
      : null
  };
}

/**
 * Actualiza el perfil guardado (IDs de MCPs, Skills y/o Plugins) para un workspace en workspaceState.
 * @param {vscode.Memento | null | undefined} workspaceState
 * @param {vscode.WorkspaceFolder | string} folderOrPath
 * @param {{ mcps?: string[], skills?: string[], plugins?: string[], installedPlugins?: string[] | null }} partialProfile
 * @returns {Promise<{ changed: boolean, profile: { mcps: string[], skills: string[], plugins: string[], installedPlugins: string[] | null } }>}
 */
async function setWorkspaceProfile(workspaceState, folderOrPath, partialProfile) {
  const state = workspaceState || extensionWorkspaceState;
  const current = getWorkspaceProfile(state, folderOrPath);
  const nextInstalledPlugins =
    partialProfile.installedPlugins === undefined
      ? current.installedPlugins
      : partialProfile.installedPlugins === null
        ? null
        : sanitizeIdList(partialProfile.installedPlugins);

  const nextProfile = {
    mcps: partialProfile.mcps !== undefined ? sanitizeIdList(partialProfile.mcps) : current.mcps,
    skills:
      partialProfile.skills !== undefined ? sanitizeIdList(partialProfile.skills) : current.skills,
    plugins:
      partialProfile.plugins !== undefined
        ? sanitizeIdList(partialProfile.plugins)
        : current.plugins,
    installedPlugins: nextInstalledPlugins
  };

  const changed =
    JSON.stringify(current.mcps) !== JSON.stringify(nextProfile.mcps) ||
    JSON.stringify(current.skills) !== JSON.stringify(nextProfile.skills) ||
    JSON.stringify(current.plugins) !== JSON.stringify(nextProfile.plugins) ||
    JSON.stringify(current.installedPlugins) !== JSON.stringify(nextProfile.installedPlugins);

  if (!state || typeof state.update !== 'function') {
    return { changed, profile: nextProfile };
  }

  const rawProfiles = state.get(WORKSPACE_PROFILES_KEY);
  /** @type {Record<string, any>} */
  const nextProfiles = isPlainObject(rawProfiles) ? { ...rawProfiles } : {};
  const key = normalizeWorkspaceKey(folderOrPath);

  if (
    nextProfile.mcps.length === 0 &&
    nextProfile.skills.length === 0 &&
    nextProfile.plugins.length === 0 &&
    nextProfile.installedPlugins === null
  ) {
    delete nextProfiles[key];
  } else {
    /** @type {Record<string, any>} */
    const storedEntry = {
      mcps: nextProfile.mcps,
      skills: nextProfile.skills
    };
    if (nextProfile.plugins.length > 0) {
      storedEntry.plugins = nextProfile.plugins;
    }
    if (nextProfile.installedPlugins !== null) {
      storedEntry.installedPlugins = nextProfile.installedPlugins;
    }
    nextProfiles[key] = storedEntry;
  }

  await state.update(WORKSPACE_PROFILES_KEY, nextProfiles);
  return { changed, profile: nextProfile };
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
 * Verifica que un valor sea un objeto plano.
 * @param {any} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Lee y parsea un archivo JSON sin mantener estado en memoria.
 * @param {string} filePath
 * @returns {Promise<{ exists: boolean, data: any, error?: Error }>}
 */
async function readJsonFile(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return { exists: true, data: JSON.parse(raw) };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, data: null };
    }
    return { exists: true, data: null, error: err };
  }
}

/**
 * Escribe un JSON formateado solo si su contenido difiere del existente en disco.
 * @param {string} filePath
 * @param {any} data
 * @returns {Promise<boolean>}
 */
async function writeJsonIfChanged(filePath, data) {
  const nextContent = JSON.stringify(data, null, 2) + '\n';
  try {
    const currentContent = await fs.readFile(filePath, 'utf8');
    if (currentContent === nextContent) {
      return false;
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, nextContent, 'utf8');
  return true;
}

/**
 * Genera una descripción compacta del transporte del servidor MCP.
 * @param {Record<string, any>} cfg
 * @returns {string}
 */
function formatServerDescription(cfg) {
  if (!isPlainObject(cfg)) {
    return '';
  }
  if (cfg.command) {
    return `stdio · ${cfg.command}`;
  }
  const remoteUrl = cfg.url || cfg.serverUrl;
  if (remoteUrl) {
    return `http · ${remoteUrl}`;
  }
  return '';
}

/**
 * Reemplaza todas las ocurrencias de ${workspaceFolder} por la ruta formateada del proyecto.
 * @param {string} str
 * @param {string} workspacePath
 * @param {'posix' | 'native'} [pathFormat]
 * @returns {string}
 */
function expandWorkspaceToken(str, workspacePath, pathFormat = DEFAULT_PATH_FORMAT) {
  const formattedWorkspace = formatConfigPath(workspacePath, pathFormat);
  if (str === WORKSPACE_TOKEN) {
    return formattedWorkspace;
  }
  if (str.startsWith(`${WORKSPACE_TOKEN}/`) || str.startsWith(`${WORKSPACE_TOKEN}\\`)) {
    const expanded = str.split(WORKSPACE_TOKEN).join(formattedWorkspace);
    return formatConfigPath(expanded, pathFormat);
  }
  return str.split(WORKSPACE_TOKEN).join(formattedWorkspace);
}

/**
 * Resuelve argumentos de CLI reemplazando ${workspaceFolder} y flags de restricción de directorio.
 * @param {any[]} args
 * @param {string} workspacePath
 * @param {'posix' | 'native'} [pathFormat]
 * @returns {any[]}
 */
function resolveArgs(args, workspacePath, pathFormat = DEFAULT_PATH_FORMAT) {
  const formattedWorkspace = formatConfigPath(workspacePath, pathFormat);
  const result = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg !== 'string') {
      result.push(applyWorkspacePath(arg, workspacePath, pathFormat));
      continue;
    }

    if (DIR_RESTRICTION_FLAGS.has(arg) && i + 1 < args.length) {
      result.push(arg);
      const nextVal = args[i + 1];
      if (typeof nextVal === 'string') {
        result.push(
          nextVal.includes(WORKSPACE_TOKEN)
            ? expandWorkspaceToken(nextVal, workspacePath, pathFormat)
            : formattedWorkspace
        );
      } else {
        result.push(formattedWorkspace);
      }
      i += 1;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    if (eqIndex > 0) {
      const flagName = arg.slice(0, eqIndex);
      if (DIR_RESTRICTION_FLAGS.has(flagName)) {
        const flagVal = arg.slice(eqIndex + 1);
        const resolvedVal = flagVal.includes(WORKSPACE_TOKEN)
          ? expandWorkspaceToken(flagVal, workspacePath, pathFormat)
          : formattedWorkspace;
        result.push(`${flagName}=${resolvedVal}`);
        continue;
      }
    }

    result.push(expandWorkspaceToken(arg, workspacePath, pathFormat));
  }
  return result;
}

/**
 * Recorre una configuración de servidor MCP aplicando la ruta del workspace abierto.
 * @param {any} value
 * @param {string} workspacePath
 * @param {'posix' | 'native'} [pathFormat]
 * @returns {any}
 */
function applyWorkspacePath(value, workspacePath, pathFormat = DEFAULT_PATH_FORMAT) {
  if (typeof value === 'string') {
    return expandWorkspaceToken(value, workspacePath, pathFormat);
  }
  if (Array.isArray(value)) {
    return value.map((item) => applyWorkspacePath(item, workspacePath, pathFormat));
  }
  if (isPlainObject(value)) {
    /** @type {Record<string, any>} */
    const resolved = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'args' && Array.isArray(entry)) {
        resolved[key] = resolveArgs(entry, workspacePath, pathFormat);
      } else {
        resolved[key] = applyWorkspacePath(entry, workspacePath, pathFormat);
      }
    }
    return resolved;
  }
  return value;
}

/**
 * Sincroniza los MCPs seleccionados en workspaceState para los workspaces abiertos hacia el mcp_config.json global,
 * resolviendo cada ID desde el catálogo maestro y expandiendo las rutas del workspace al vuelo.
 * @param {string[]} workspacePaths
 * @param {string} catalogPath
 * @param {string} globalConfigPath
 * @param {{ pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null, catalogServers?: Record<string, any> }} [options]
 * @returns {Promise<{ synced: boolean, written?: boolean, serverNames: string[], reason?: string, error?: Error, invalidPath?: string }>}
 */
async function syncWorkspaceMcpsToGlobal(workspacePaths, catalogPath, globalConfigPath, options = {}) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) {
    return { synced: false, serverNames: [], reason: 'no-workspace' };
  }

  const pathFormat = options.pathFormat || DEFAULT_PATH_FORMAT;
  const workspaceState = options.workspaceState || extensionWorkspaceState;

  /** @type {Record<string, any>} */
  let catalogServers;
  if (isPlainObject(options.catalogServers)) {
    catalogServers = options.catalogServers;
  } else {
    const catalogRes = await readJsonFile(catalogPath);
    if (catalogRes.error) {
      return {
        synced: false,
        serverNames: [],
        error: catalogRes.error,
        invalidPath: catalogPath
      };
    }
    if (!catalogRes.exists) {
      return { synced: false, serverNames: [], reason: 'missing-catalog' };
    }
    if (!catalogRes.data || !isPlainObject(catalogRes.data.mcpServers)) {
      return {
        synced: false,
        serverNames: [],
        error: new Error('Invalid mcpServers object'),
        invalidPath: catalogPath
      };
    }
    catalogServers = catalogRes.data.mcpServers;
  }

  /** @type {Record<string, any>} */
  const mergedServers = {};

  for (const rawWorkspacePath of workspacePaths) {
    const workspacePath = getWorkspacePath(rawWorkspacePath);
    const { mcps } = getWorkspaceProfile(workspaceState, workspacePath);

    for (const name of mcps) {
      if (!Object.prototype.hasOwnProperty.call(catalogServers, name)) {
        continue;
      }
      const rawCfg = catalogServers[name];
      if (isPlainObject(rawCfg)) {
        if (rawCfg.disabled === true) {
          continue;
        }
        const { disabled, ...cleanCfg } = rawCfg;
        mergedServers[name] = applyWorkspacePath(cleanCfg, workspacePath, pathFormat);
      } else {
        mergedServers[name] = applyWorkspacePath(rawCfg, workspacePath, pathFormat);
      }
    }
  }

  const written = await writeJsonIfChanged(globalConfigPath, { mcpServers: mergedServers });
  return {
    synced: true,
    written,
    serverNames: Object.keys(mergedServers)
  };
}

/**
 * Quita comillas simples o dobles envolventes de un valor YAML escalar simple.
 * @param {string} value
 * @returns {string}
 */
function unquoteYamlValue(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parsea los campos name y description del frontmatter YAML de un archivo SKILL.md.
 * @param {string} content
 * @returns {{ name: string | null, description: string }}
 */
function parseSkillFrontmatter(content) {
  if (typeof content !== 'string') {
    return { name: null, description: '' };
  }
  const normalized = content.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return { name: null, description: '' };
  }

  const lines = match[1].split(/\r?\n/);
  /** @type {Record<string, string>} */
  const fields = {};
  /** @type {string | null} */
  let currentKey = null;
  /** @type {string[]} */
  let blockLines = [];

  const flushBlock = () => {
    if (currentKey) {
      const joined = blockLines
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      fields[currentKey] = joined;
    }
    currentKey = null;
    blockLines = [];
  };

  for (const line of lines) {
    if (currentKey && (/^[ \t]+/.test(line) || line.trim() === '')) {
      blockLines.push(line);
      continue;
    }

    if (currentKey) {
      flushBlock();
    }

    const keyMatch = line.match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/);
    if (!keyMatch) {
      continue;
    }

    const key = keyMatch[1].toLowerCase();
    const rawVal = keyMatch[2].trim();

    if (key !== 'name' && key !== 'description') {
      continue;
    }

    if (/^[>|][+-]?$/.test(rawVal) || rawVal === '') {
      currentKey = key;
      blockLines = [];
    } else {
      currentKey = key;
      blockLines = [unquoteYamlValue(rawVal)];
    }
  }

  if (currentKey) {
    flushBlock();
  }

  return {
    name: fields.name ? fields.name : null,
    description: fields.description ? fields.description : ''
  };
}

/**
 * Escanea un directorio de skills (un nivel de profundidad) buscando subcarpetas con SKILL.md.
 * @param {string} dirPath
 * @returns {Promise<{ exists: boolean, skills: Array<{ dirName: string, name: string, description: string, skillPath: string }> }>}
 */
async function listSkillsInDir(dirPath) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, skills: [] };
    }
    throw err;
  }

  /** @type {Array<{ dirName: string, name: string, description: string, skillPath: string }>} */
  const skills = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const skillPath = path.join(dirPath, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        const stats = await fs.stat(skillPath);
        isDir = stats.isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      continue;
    }

    const skillMdPath = path.join(skillPath, 'SKILL.md');
    let rawMd;
    try {
      rawMd = await fs.readFile(skillMdPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        continue;
      }
      throw err;
    }

    const fm = parseSkillFrontmatter(rawMd);
    skills.push({
      dirName: entry.name,
      name: fm.name || entry.name,
      description: fm.description || '',
      skillPath
    });
  }

  skills.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return { exists: true, skills };
}

/**
 * Normaliza una ruta de entrada de skills.json expandiendo home tokens y resolviendo separadores para comparación.
 * @param {string} entryPath
 * @returns {string}
 */
function normalizeConfigPath(entryPath) {
  const resolved = resolveFsPath(entryPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Determina si una ruta de entrada en skills.json apunta al directorio del catálogo de skills.
 * @param {any} entryPath
 * @param {string} skillsCatalogDir
 * @returns {boolean}
 */
function isSkillsCatalogPath(entryPath, skillsCatalogDir) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) {
    return false;
  }
  return normalizeConfigPath(entryPath) === normalizeConfigPath(skillsCatalogDir);
}

/**
 * Construye el siguiente objeto para ~/.gemini/config/skills.json preservando inherits y otros entries.
 * @param {any} existingData
 * @param {string[]} selectedDirNames
 * @param {string} skillsCatalogDir
 * @param {'posix' | 'native'} [pathFormat]
 * @returns {Record<string, any>}
 */
function buildNextSkillsConfig(
  existingData,
  selectedDirNames,
  skillsCatalogDir,
  pathFormat = DEFAULT_PATH_FORMAT
) {
  /** @type {Record<string, any>} */
  const nextConfig = isPlainObject(existingData) ? { ...existingData } : {};
  const existingEntries = Array.isArray(nextConfig.entries) ? nextConfig.entries : [];

  const preservedEntries = existingEntries.filter(
    (entry) => !(isPlainObject(entry) && isSkillsCatalogPath(entry.path, skillsCatalogDir))
  );

  const uniqueSorted = Array.from(new Set(selectedDirNames)).sort((a, b) => a.localeCompare(b));
  if (uniqueSorted.length > 0) {
    preservedEntries.push({
      path: formatConfigPath(skillsCatalogDir, pathFormat),
      include_only: uniqueSorted
    });
  }

  nextConfig.entries = preservedEntries;
  return nextConfig;
}

/**
 * Sincroniza las skills seleccionadas en workspaceState para los workspaces abiertos hacia ~/.gemini/config/skills.json.
 * @param {string[]} workspacePaths
 * @param {string} globalSkillsConfigPath
 * @param {string} skillsCatalogDir
 * @param {{ pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} [options]
 * @returns {Promise<{ synced: boolean, written?: boolean, skillNames: string[], reason?: string, error?: Error, invalidPath?: string }>}
 */
async function syncWorkspaceSkillsToGlobal(
  workspacePaths,
  globalSkillsConfigPath,
  skillsCatalogDir,
  options = {}
) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) {
    return { synced: false, skillNames: [], reason: 'no-workspace' };
  }

  const pathFormat = options.pathFormat || DEFAULT_PATH_FORMAT;
  const workspaceState = options.workspaceState || extensionWorkspaceState;

  const [catalogRes, globalRes] = await Promise.all([
    listSkillsInDir(skillsCatalogDir),
    readJsonFile(globalSkillsConfigPath)
  ]);

  const availableSet = new Set(catalogRes.skills.map((skill) => skill.dirName));
  /** @type {Set<string>} */
  const mergedSkills = new Set();

  for (const rawWorkspacePath of workspacePaths) {
    const { skills } = getWorkspaceProfile(workspaceState, rawWorkspacePath);
    for (const dirName of skills) {
      if (!catalogRes.exists || availableSet.has(dirName)) {
        mergedSkills.add(dirName);
      }
    }
  }

  const sortedSkills = Array.from(mergedSkills).sort((a, b) => a.localeCompare(b));
  const existingGlobalData = globalRes.exists && !globalRes.error ? globalRes.data : null;
  const nextGlobalConfig = buildNextSkillsConfig(
    existingGlobalData,
    sortedSkills,
    skillsCatalogDir,
    pathFormat
  );

  const written = await writeJsonIfChanged(globalSkillsConfigPath, nextGlobalConfig);
  return {
    synced: true,
    written,
    skillNames: sortedSkills
  };
}

/**
 * Escribe un JSON formateado de forma atómica (archivo temporal + rename) solo si su contenido difiere.
 * Pensado para archivos sensibles como ~/.gemini/config/config.json.
 * @param {string} filePath
 * @param {any} data
 * @returns {Promise<boolean>}
 */
async function writeJsonAtomicIfChanged(filePath, data) {
  const nextContent = JSON.stringify(data, null, 2) + '\n';
  try {
    const currentContent = await fs.readFile(filePath, 'utf8');
    if (currentContent === nextContent) {
      return false;
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.agy-quickpick.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  try {
    await fs.writeFile(tmpPath, nextContent, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
    return true;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Elimina comentarios de línea/bloque y comas finales de JSONC preservando literales de cadena.
 * @param {string} raw
 * @returns {string}
 */
function stripJsoncCommentsAndTrailingCommas(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  let withoutComments = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    withoutComments += ch;
    i += 1;
  }

  // Elimina comas finales antes de } o ] fuera de strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < withoutComments.length; j += 1) {
    const ch = withoutComments[j];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < withoutComments.length && /\s/.test(withoutComments[k])) {
        k += 1;
      }
      if (withoutComments[k] === '}' || withoutComments[k] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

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

const PLUGIN_MANIFEST_CANDIDATES = [
  'plugin.json',
  path.join('.antigravity-plugin', 'plugin.json'),
  path.join('.gemini-plugin', 'plugin.json')
];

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
  const workspaceState = options.workspaceState || extensionWorkspaceState;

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
 * Elimina un directorio recursivamente; en Windows intenta quitar atributos de solo lectura
 * (por ejemplo archivos dentro de .git/objects) antes de reintentar si falla con EPERM/EACCES.
 * @param {string} targetDir
 * @returns {Promise<void>}
 */
async function removeDirectorySafely(targetDir) {
  try {
    await fs.rm(targetDir, { recursive: true, force: true });
  } catch (err) {
    if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) {
      throw err;
    }
    const makeWritable = async (currentPath) => {
      try {
        const stats = await fs.lstat(currentPath);
        if (stats.isSymbolicLink()) {
          return;
        }
        if (stats.isDirectory()) {
          await fs.chmod(currentPath, 0o777).catch(() => {});
          const children = await fs.readdir(currentPath).catch(() => []);
          for (const child of children) {
            await makeWritable(path.join(currentPath, child));
          }
        } else {
          await fs.chmod(currentPath, 0o666).catch(() => {});
        }
      } catch {
        // Ignorar errores puntuales de permisos y dejar que fs.rm decida.
      }
    };
    await makeWritable(targetDir);
    await fs.rm(targetDir, { recursive: true, force: true });
  }
}

/**
 * Mueve una carpeta de skill entre directorios (con fallback copy+rm si cambia de volumen
 * y rollback automático si el borrado del origen falla, para evitar duplicados).
 * @param {string} srcDir
 * @param {string} destDir
 * @returns {Promise<void>}
 */
async function moveDirectory(srcDir, destDir) {
  if (await pathExists(destDir)) {
    const existsErr = new Error(`Target directory already exists: ${destDir}`);
    existsErr.code = 'EEXIST';
    throw existsErr;
  }
  await fs.mkdir(path.dirname(destDir), { recursive: true });
  try {
    await fs.rename(srcDir, destDir);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      await fs.cp(srcDir, destDir, { recursive: true });
      try {
        await removeDirectorySafely(srcDir);
      } catch (rmErr) {
        await removeDirectorySafely(destDir).catch(() => {});
        throw rmErr;
      }
      return;
    }
    throw err;
  }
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
 * Verifica si una ruta existe en disco.
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Lista los nombres de carpetas/entradas presentes en un directorio de skills para detectar colisiones.
 * @param {string | undefined} dirPath
 * @returns {Promise<Set<string>>}
 */
async function listSkillEntryNames(dirPath) {
  if (!dirPath) {
    return new Set();
  }
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return new Set(
      entries
        .filter((entry) => !entry.name.startsWith('.'))
        .map((entry) => (process.platform === 'win32' ? entry.name.toLowerCase() : entry.name))
    );
  } catch {
    return new Set();
  }
}

/**
 * Copia de forma segura el contenido de un catálogo anterior (mcp_config.json, skills/ y plugins/)
 * hacia un catálogo destino solo cuando el destino está vacío, sin borrar ni sobrescribir nada existente.
 * Omite skills que ya existan en excludeSkillNames (por ejemplo en globalSkillsDir) para evitar duplicados.
 * @param {{ sourceCatalogPath: string, sourceSkillsDir: string, sourcePluginsDir?: string, targetCatalogPath: string, targetSkillsDir: string, targetPluginsDir?: string, excludeSkillNames?: Set<string> | string[], excludePluginNames?: Set<string> | string[] }} params
 * @returns {Promise<{ migratedMcps: string[], migratedSkills: string[], migratedPlugins: string[] }>}
 */
async function copyCatalogIfTargetEmpty({
  sourceCatalogPath,
  sourceSkillsDir,
  sourcePluginsDir,
  targetCatalogPath,
  targetSkillsDir,
  targetPluginsDir,
  excludeSkillNames,
  excludePluginNames
}) {
  /** @type {string[]} */
  let migratedMcps = [];
  /** @type {string[]} */
  const migratedSkills = [];
  /** @type {string[]} */
  const migratedPlugins = [];

  const buildExcludedSet = (names) => {
    const result = new Set();
    if (names) {
      for (const name of names) {
        if (typeof name === 'string' && name.trim()) {
          result.add(process.platform === 'win32' ? name.toLowerCase() : name);
        }
      }
    }
    return result;
  };

  const normalizedExcluded = buildExcludedSet(excludeSkillNames);
  const normalizedExcludedPlugins = buildExcludedSet(excludePluginNames);

  if (normalizeConfigPath(sourceCatalogPath) !== normalizeConfigPath(targetCatalogPath)) {
    const sourceMcpRes = await readJsonFile(sourceCatalogPath);
    if (sourceMcpRes.exists && !sourceMcpRes.error && sourceMcpRes.data && isPlainObject(sourceMcpRes.data.mcpServers)) {
      const sourceServers = sourceMcpRes.data.mcpServers;
      const sourceNames = Object.keys(sourceServers);
      if (sourceNames.length > 0) {
        const targetMcpRes = await readJsonFile(targetCatalogPath);
        const targetEmpty =
          !targetMcpRes.exists ||
          (!targetMcpRes.error &&
            targetMcpRes.data &&
            isPlainObject(targetMcpRes.data.mcpServers) &&
            Object.keys(targetMcpRes.data.mcpServers).length === 0);
        if (targetEmpty) {
          await writeJsonIfChanged(targetCatalogPath, { mcpServers: sourceServers });
          migratedMcps = sourceNames.sort((a, b) => a.localeCompare(b));
        }
      }
    }
  }

  if (normalizeConfigPath(sourceSkillsDir) !== normalizeConfigPath(targetSkillsDir)) {
    if (await pathExists(sourceSkillsDir)) {
      const sourceEntries = await fs.readdir(sourceSkillsDir, { withFileTypes: true }).catch(() => []);
      if (sourceEntries.length > 0) {
        const targetExists = await pathExists(targetSkillsDir);
        const targetEntries = targetExists
          ? await fs.readdir(targetSkillsDir, { withFileTypes: true }).catch(() => [])
          : [];
        if (targetEntries.length === 0) {
          await fs.mkdir(targetSkillsDir, { recursive: true });
          for (const entry of sourceEntries) {
            const compareKey = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
            if (normalizedExcluded.has(compareKey)) {
              continue;
            }
            const srcPath = path.join(sourceSkillsDir, entry.name);
            const destPath = path.join(targetSkillsDir, entry.name);
            await fs.cp(srcPath, destPath, { recursive: true });
            migratedSkills.push(entry.name);
          }
          migratedSkills.sort((a, b) => a.localeCompare(b));
        }
      }
    }
  }

  if (
    sourcePluginsDir &&
    targetPluginsDir &&
    normalizeConfigPath(sourcePluginsDir) !== normalizeConfigPath(targetPluginsDir)
  ) {
    if (await pathExists(sourcePluginsDir)) {
      const sourceEntries = await fs.readdir(sourcePluginsDir, { withFileTypes: true }).catch(() => []);
      if (sourceEntries.length > 0) {
        const targetExists = await pathExists(targetPluginsDir);
        const targetEntries = targetExists
          ? await fs.readdir(targetPluginsDir, { withFileTypes: true }).catch(() => [])
          : [];
        if (targetEntries.length === 0) {
          await fs.mkdir(targetPluginsDir, { recursive: true });
          for (const entry of sourceEntries) {
            const compareKey = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
            if (normalizedExcludedPlugins.has(compareKey)) {
              continue;
            }
            const srcPath = path.join(sourcePluginsDir, entry.name);
            const destPath = path.join(targetPluginsDir, entry.name);
            await fs.cp(srcPath, destPath, { recursive: true });
            migratedPlugins.push(entry.name);
          }
          migratedPlugins.sort((a, b) => a.localeCompare(b));
        }
      }
    }
  }

  return { migratedMcps, migratedSkills, migratedPlugins };
}

/**
 * Inicializa de forma segura la carpeta de skills del catálogo, la carpeta de plugins del catálogo
 * y el archivo catálogo maestro de MCPs.
 * Si el destino está vacío y existe un catálogo previo (por ejemplo el legado ~/agy-quickpick al usar
 * globalStorageUri por defecto), copia sus MCPs, skills y plugins automáticamente sin borrar el origen
 * y omitiendo las skills/plugins que ya existan en global para evitar duplicados.
 * Si el catálogo de MCPs no existe aún, importa los servidores existentes desde ~/.gemini/config/mcp_config.json.
 * Si el catálogo ya existe, importa únicamente los servidores nuevos del global que aún no estén en el catálogo,
 * sin sobrescribir entradas existentes ni vaciar la configuración global.
 * @param {{ catalogDir?: string, catalogPath: string, globalConfigPath: string, skillsCatalogDir: string, pluginsCatalogDir?: string, globalSkillsDir?: string, globalPluginsDir?: string, legacyCatalogDir?: string }} paths
 * @returns {Promise<{ catalogPath: string, skillsCatalogDir: string, pluginsCatalogDir?: string, createdCatalogFile: boolean, mergedCatalogFile: boolean, createdSkillsDir: boolean, createdPluginsDir: boolean, importedMcpNames: string[], migratedFromLegacy: boolean, migratedMcpNames: string[], migratedSkillNames: string[], migratedPluginNames: string[], globalMcpInvalidJson: boolean, catalogMcpInvalidJson: boolean, alreadyInitialized: boolean }>}
 */
async function initializeCatalogPaths({
  catalogDir,
  catalogPath,
  globalConfigPath,
  skillsCatalogDir,
  pluginsCatalogDir,
  globalSkillsDir,
  globalPluginsDir,
  legacyCatalogDir
}) {
  let createdSkillsDir = false;
  let createdPluginsDir = false;
  let createdCatalogFile = false;
  let mergedCatalogFile = false;
  /** @type {string[]} */
  let importedMcpNames = [];
  let migratedFromLegacy = false;
  /** @type {string[]} */
  let migratedMcpNames = [];
  /** @type {string[]} */
  let migratedSkillNames = [];
  /** @type {string[]} */
  let migratedPluginNames = [];
  let globalMcpInvalidJson = false;
  let catalogMcpInvalidJson = false;

  if (catalogDir) {
    await fs.mkdir(catalogDir, { recursive: true });
  }

  const skillsDirExistedBefore = await pathExists(skillsCatalogDir);
  const pluginsDirExistedBefore = pluginsCatalogDir ? await pathExists(pluginsCatalogDir) : true;
  const catalogFileExistedBefore = await pathExists(catalogPath);

  if (legacyCatalogDir && (await pathExists(legacyCatalogDir))) {
    const effectiveGlobalSkillsDir =
      globalSkillsDir || (globalConfigPath ? path.join(path.dirname(globalConfigPath), 'skills') : undefined);
    const effectiveGlobalPluginsDir =
      globalPluginsDir || (globalConfigPath ? path.join(path.dirname(globalConfigPath), 'plugins') : undefined);
    const [existingGlobalSkills, existingGlobalPlugins] = await Promise.all([
      listSkillEntryNames(effectiveGlobalSkillsDir),
      listSkillEntryNames(effectiveGlobalPluginsDir)
    ]);
    const legacyMigration = await copyCatalogIfTargetEmpty({
      sourceCatalogPath: path.join(legacyCatalogDir, 'mcp_config.json'),
      sourceSkillsDir: path.join(legacyCatalogDir, 'skills'),
      sourcePluginsDir: pluginsCatalogDir ? path.join(legacyCatalogDir, 'plugins') : undefined,
      targetCatalogPath: catalogPath,
      targetSkillsDir: skillsCatalogDir,
      targetPluginsDir: pluginsCatalogDir,
      excludeSkillNames: existingGlobalSkills,
      excludePluginNames: existingGlobalPlugins
    });
    migratedMcpNames = legacyMigration.migratedMcps;
    migratedSkillNames = legacyMigration.migratedSkills;
    migratedPluginNames = legacyMigration.migratedPlugins;
    migratedFromLegacy =
      migratedMcpNames.length > 0 ||
      migratedSkillNames.length > 0 ||
      migratedPluginNames.length > 0;
  }

  if (!(await pathExists(skillsCatalogDir))) {
    await fs.mkdir(skillsCatalogDir, { recursive: true });
    createdSkillsDir = true;
  } else if (!skillsDirExistedBefore) {
    createdSkillsDir = true;
  }

  if (pluginsCatalogDir) {
    if (!(await pathExists(pluginsCatalogDir))) {
      await fs.mkdir(pluginsCatalogDir, { recursive: true });
      createdPluginsDir = true;
    } else if (!pluginsDirExistedBefore) {
      createdPluginsDir = true;
    }
  }

  const globalRes = await readJsonFile(globalConfigPath);
  /** @type {Record<string, any>} */
  let globalServers = {};
  if (globalRes.error) {
    globalMcpInvalidJson = true;
  } else if (globalRes.exists && globalRes.data && isPlainObject(globalRes.data.mcpServers)) {
    globalServers = globalRes.data.mcpServers;
  }

  if (!(await pathExists(catalogPath))) {
    importedMcpNames = Object.keys(globalServers).sort((a, b) => a.localeCompare(b));
    await writeJsonIfChanged(catalogPath, { mcpServers: globalServers });
    createdCatalogFile = true;
  } else {
    if (!catalogFileExistedBefore) {
      createdCatalogFile = true;
    }
    if (Object.keys(globalServers).length > 0) {
      const catalogRes = await readJsonFile(catalogPath);
      if (catalogRes.error) {
        catalogMcpInvalidJson = true;
      } else {
        const existingData = isPlainObject(catalogRes.data) ? catalogRes.data : {};
        const existingServers = isPlainObject(existingData.mcpServers) ? existingData.mcpServers : {};
        /** @type {Record<string, any>} */
        const mergedServers = { ...existingServers };
        /** @type {string[]} */
        const addedNames = [];

        for (const [name, config] of Object.entries(globalServers)) {
          if (!Object.prototype.hasOwnProperty.call(existingServers, name)) {
            mergedServers[name] = config;
            addedNames.push(name);
          }
        }

        if (addedNames.length > 0) {
          importedMcpNames = addedNames.sort((a, b) => a.localeCompare(b));
          await writeJsonIfChanged(catalogPath, { ...existingData, mcpServers: mergedServers });
          mergedCatalogFile = true;
        }
      }
    }
  }

  return {
    catalogPath,
    skillsCatalogDir,
    pluginsCatalogDir,
    createdCatalogFile,
    mergedCatalogFile,
    createdSkillsDir,
    createdPluginsDir,
    importedMcpNames,
    migratedFromLegacy,
    migratedMcpNames,
    migratedSkillNames,
    migratedPluginNames,
    globalMcpInvalidJson,
    catalogMcpInvalidJson,
    alreadyInitialized:
      !createdCatalogFile &&
      !mergedCatalogFile &&
      !createdSkillsDir &&
      !createdPluginsDir &&
      !migratedFromLegacy
  };
}

/**
 * Sincroniza el perfil guardado en workspaceState para los workspaces abiertos hacia ~/.gemini/config/.
 * @param {{ notify?: boolean, skipMcpSync?: boolean }} [options]
 */
async function syncCurrentWorkspace(options = {}) {
  const { notify = false, skipMcpSync = false } = options;
  const workspacePaths = getOpenWorkspacePaths();
  if (workspacePaths.length === 0) {
    if (notify) {
      vscode.window.showWarningMessage(t('No project folder is currently open.'));
    }
    return undefined;
  }

  const {
    catalogPath,
    globalConfigPath,
    globalSkillsConfigPath,
    skillsCatalogDir,
    globalPluginsDir,
    pluginsCatalogDir,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    pathFormat
  } = getGlobalPaths();
  const syncOptions = { pathFormat, workspaceState: extensionWorkspaceState };
  const [mcpResult, skillsResult, pluginsResult] = await Promise.all([
    skipMcpSync
      ? Promise.resolve({ synced: false, serverNames: [], reason: 'initial-import-preserved' })
      : syncWorkspaceMcpsToGlobal(workspacePaths, catalogPath, globalConfigPath, syncOptions),
    syncWorkspaceSkillsToGlobal(workspacePaths, globalSkillsConfigPath, skillsCatalogDir, syncOptions),
    syncWorkspacePluginsToGlobal(
      workspacePaths,
      globalPluginsConfigPath,
      globalAntigravityConfigPath,
      globalPluginsDir,
      pluginsCatalogDir,
      syncOptions
    )
  ]);

  if (mcpResult.error) {
    vscode.window.showWarningMessage(
      t('Could not sync MCPs to global because {0} contains invalid JSON.', mcpResult.invalidPath)
    );
  }
  if (skillsResult.error) {
    vscode.window.showWarningMessage(
      t(
        'Could not sync Skills to global because {0} contains invalid JSON.',
        skillsResult.invalidPath
      )
    );
  }
  if (pluginsResult.error) {
    vscode.window.showWarningMessage(
      t(
        'Could not sync Plugins to global because {0} contains invalid JSON.',
        pluginsResult.invalidPath
      )
    );
  }

  const anyWritten =
    (mcpResult.synced && mcpResult.written) ||
    (skillsResult.synced && skillsResult.written) ||
    (pluginsResult.synced && pluginsResult.written);
  const hasErrors = Boolean(mcpResult.error || skillsResult.error || pluginsResult.error);

  const buildSummaryParts = () => {
    const mcpSummary =
      mcpResult.serverNames.length === 0
        ? t('0 MCPs')
        : t('{0} MCPs ({1})', mcpResult.serverNames.length, mcpResult.serverNames.join(', '));
    const skillsSummary =
      skillsResult.skillNames.length === 0
        ? t('0 skills')
        : t('{0} skills ({1})', skillsResult.skillNames.length, skillsResult.skillNames.join(', '));
    const pluginsSummary =
      pluginsResult.pluginNames.length === 0
        ? t('0 plugins')
        : t('{0} plugins ({1})', pluginsResult.pluginNames.length, pluginsResult.pluginNames.join(', '));
    return { mcpSummary, skillsSummary, pluginsSummary };
  };

  if (anyWritten) {
    if (notify && !hasErrors) {
      const { mcpSummary, skillsSummary, pluginsSummary } = buildSummaryParts();
      vscode.window.showInformationMessage(
        t('Synced with global · {0} · {1} · {2}.', mcpSummary, skillsSummary, pluginsSummary)
      );
    }
    await reloadIdeWindow();
    return { mcpResult, skillsResult, pluginsResult };
  }

  if (notify && !hasErrors) {
    const { mcpSummary, skillsSummary, pluginsSummary } = buildSummaryParts();
    vscode.window.showInformationMessage(
      t('Already in sync · {0} · {1} · {2}.', mcpSummary, skillsSummary, pluginsSummary)
    );
  }

  return { mcpResult, skillsResult, pluginsResult };
}

/**
 * Carga el estado de MCPs del catálogo maestro y del perfil en workspaceState.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string} catalogPath
 * @param {vscode.Memento | null} [workspaceState]
 */
async function loadMcpState(folder, catalogPath, workspaceState = extensionWorkspaceState) {
  const catalogRes = await readJsonFile(catalogPath);

  if (!catalogRes.exists) {
    return { ok: false, reason: 'missing-catalog', catalogPath };
  }

  if (catalogRes.error || !catalogRes.data || !isPlainObject(catalogRes.data.mcpServers)) {
    return { ok: false, reason: 'invalid-catalog', catalogPath };
  }

  const catalogServers = catalogRes.data.mcpServers;
  const serverNames = Object.keys(catalogServers).sort((a, b) => a.localeCompare(b));
  const { mcps } = getWorkspaceProfile(workspaceState, folder);
  const activeSet = new Set(mcps);

  const mcpEditButton = {
    iconPath: new vscode.ThemeIcon('json'),
    tooltip: t('Edit in mcp_config.json'),
    agyAction: 'edit-mcp'
  };

  const items = serverNames.map((name) => {
    return {
      label: `$(mcp) ${name}`,
      picked: activeSet.has(name),
      buttons: [mcpEditButton],
      agyType: 'mcp',
      agyId: name,
      agyCatalogPath: catalogPath
    };
  });

  return {
    ok: true,
    catalogServers,
    items
  };
}

/**
 * Guarda los IDs de MCPs en workspaceState y los sincroniza al global resolviéndolos desde el catálogo.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string[]} selectedNames
 * @param {Record<string, any>} catalogServers
 * @param {string} catalogPath
 * @param {string} globalConfigPath
 * @param {{ pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} [options]
 */
async function saveMcpSelection(
  folder,
  selectedNames,
  catalogServers,
  catalogPath,
  globalConfigPath,
  options = {}
) {
  const pathFormat = options.pathFormat || DEFAULT_PATH_FORMAT;
  const workspaceState = options.workspaceState || extensionWorkspaceState;
  const { changed: profileChanged } = await setWorkspaceProfile(workspaceState, folder, {
    mcps: selectedNames
  });

  const syncPaths = getOpenWorkspacePaths(folder);
  const syncResult = await syncWorkspaceMcpsToGlobal(syncPaths, catalogPath, globalConfigPath, {
    pathFormat,
    workspaceState,
    catalogServers
  });

  return { profileChanged, syncResult };
}

/**
 * Carga el estado de skills desde el catálogo de skills y el perfil en workspaceState.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string} skillsCatalogDir
 * @param {vscode.Memento | null} [workspaceState]
 */
async function loadSkillsState(folder, skillsCatalogDir, workspaceState = extensionWorkspaceState) {
  const catalogRes = await listSkillsInDir(skillsCatalogDir);

  if (!catalogRes.exists) {
    return { ok: false, reason: 'missing-catalog', skillsCatalogDir };
  }

  const { skills } = getWorkspaceProfile(workspaceState, folder);
  const activeSet = new Set(skills);

  const skillOpenFileButton = {
    iconPath: new vscode.ThemeIcon('go-to-file'),
    tooltip: t('Open SKILL.md'),
    agyAction: 'open-skill-file'
  };
  const skillOpenFolderButton = {
    iconPath: new vscode.ThemeIcon('folder-opened'),
    tooltip: t('Open skill folder'),
    agyAction: 'open-skill-folder'
  };

  const showSkillDescriptions = Boolean(
    vscode.workspace.getConfiguration(CONFIG_SECTION).get('showSkillDescriptions', false)
  );

  const items = catalogRes.skills.map((skill) => {
    const descParts = [];
    if (skill.name !== skill.dirName) {
      descParts.push(skill.dirName);
    }
    if (skill.description) {
      descParts.push(skill.description);
    }
    const fullDescription = descParts.join(' · ');
    return {
      label: `$(notebook) ${skill.name}`,
      description: showSkillDescriptions ? fullDescription || undefined : undefined,
      picked: activeSet.has(skill.dirName),
      buttons: [skillOpenFileButton, skillOpenFolderButton],
      agyType: 'skill',
      agyId: skill.dirName,
      agyDescription: fullDescription,
      agySkillDir: path.join(skillsCatalogDir, skill.dirName)
    };
  });

  return {
    ok: true,
    skills: catalogRes.skills,
    items
  };
}

/**
 * Guarda los IDs de skills en workspaceState y los sincroniza al global (~/.gemini/config/skills.json).
 * @param {vscode.WorkspaceFolder} folder
 * @param {string[]} selectedDirNames
 * @param {string} skillsCatalogDir
 * @param {string} globalSkillsConfigPath
 * @param {{ pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} [options]
 */
async function saveSkillsSelection(
  folder,
  selectedDirNames,
  skillsCatalogDir,
  globalSkillsConfigPath,
  options = {}
) {
  const pathFormat = options.pathFormat || DEFAULT_PATH_FORMAT;
  const workspaceState = options.workspaceState || extensionWorkspaceState;
  const { changed: profileChanged } = await setWorkspaceProfile(workspaceState, folder, {
    skills: selectedDirNames
  });

  const syncPaths = getOpenWorkspacePaths(folder);
  const syncResult = await syncWorkspaceSkillsToGlobal(
    syncPaths,
    globalSkillsConfigPath,
    skillsCatalogDir,
    { pathFormat, workspaceState }
  );

  return { profileChanged, syncResult, selectedDirNames };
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
  workspaceState = extensionWorkspaceState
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
      label: `$(extensions) ${plugin.name}`,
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
  const workspaceState = options.workspaceState || extensionWorkspaceState;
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
 * Abre plugin.json de un plugin en el editor.
 * @param {string} manifestPath
 */
async function openPluginManifest(manifestPath) {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(manifestPath));
  await vscode.window.showTextDocument(doc);
}

/**
 * Abre mcp_config.json en el editor y posiciona el cursor en el servidor indicado.
 * @param {string} catalogPath
 * @param {string} mcpName
 */
async function openMcpInCatalog(catalogPath, mcpName) {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(catalogPath));
  const editor = await vscode.window.showTextDocument(doc);
  const needle = JSON.stringify(mcpName);
  const idx = doc.getText().indexOf(needle);
  if (idx >= 0) {
    const pos = doc.positionAt(idx);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }
}

/**
 * Abre SKILL.md de una skill en el editor.
 * @param {string} skillDir
 */
async function openSkillFile(skillDir) {
  const skillFilePath = path.join(skillDir, 'SKILL.md');
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(skillFilePath));
  await vscode.window.showTextDocument(doc);
}

function matchesDescriptionQuery(description, query) {
  const tokens = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0 || !description) {
    return false;
  }
  const haystack = description.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Muestra un QuickPick multi-select con botones en la barra de título y en cada ítem.
 * @param {any[]} items
 * @param {{ title: string, placeHolder: string, matchOnDescription?: boolean, matchOnDetail?: boolean }} options
 * @returns {Promise<any[] | undefined>}
 */
function showMultiQuickPickWithButtons(items, options) {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick();
    qp.canSelectMany = true;
    qp.title = options.title;
    qp.placeholder = options.placeHolder;
    qp.matchOnDescription = Boolean(options.matchOnDescription);
    qp.matchOnDetail = Boolean(options.matchOnDetail);

    const hasDescribableItems = items.some(
      (item) => item.agyType === 'skill' || item.agyType === 'plugin'
    );
    let showSkillDescriptions = Boolean(
      vscode.workspace.getConfiguration(CONFIG_SECTION).get('showSkillDescriptions', false)
    );

    const openCatalogBtn = {
      iconPath: new vscode.ThemeIcon('folder-opened'),
      tooltip: t('Open Catalog Folder'),
      agyHeaderAction: 'open-catalog'
    };

    const buildHeaderButtons = () => {
      if (!hasDescribableItems) {
        return [openCatalogBtn];
      }
      const toggleDescBtn = {
        iconPath: new vscode.ThemeIcon(showSkillDescriptions ? 'eye-closed' : 'eye'),
        tooltip: showSkillDescriptions
          ? t('Hide descriptions')
          : t('Show descriptions'),
        agyHeaderAction: 'toggle-descriptions'
      };
      return [toggleDescBtn, openCatalogBtn];
    };

    const getItemKey = (item) =>
      item && item.agyType && item.agyId ? `${item.agyType}:${item.agyId}` : '';

    const selectedKeys = new Set(
      items.filter((item) => item.picked).map(getItemKey).filter(Boolean)
    );

    let isRefreshingItems = false;
    const refreshItems = (query) => {
      isRefreshingItems = true;
      try {
        const nextItems = items.map((item) => {
          if (item.agyType !== 'skill' && item.agyType !== 'plugin') {
            return item;
          }
          const hiddenMatch =
            !showSkillDescriptions && matchesDescriptionQuery(item.agyDescription, query);
          return {
            ...item,
            description: showSkillDescriptions
              ? item.agyDescription || undefined
              : item.agyCompactDescription || undefined,
            alwaysShow: hiddenMatch
          };
        });
        items = nextItems;
        qp.items = nextItems;
        qp.selectedItems = nextItems.filter((item) => selectedKeys.has(getItemKey(item)));
      } finally {
        isRefreshingItems = false;
      }
    };

    qp.buttons = buildHeaderButtons();
    refreshItems('');

    let resolved = false;
    const finish = (value) => {
      if (!resolved) {
        resolved = true;
        resolve(value);
      }
    };

    qp.onDidChangeSelection((selection) => {
      if (isRefreshingItems) {
        return;
      }
      selectedKeys.clear();
      for (const item of selection) {
        const key = getItemKey(item);
        if (key) {
          selectedKeys.add(key);
        }
      }
    });

    qp.onDidChangeValue((value) => {
      if (showSkillDescriptions || !hasDescribableItems) {
        return;
      }
      const needsUpdate = items.some((item) => {
        if (item.agyType !== 'skill' && item.agyType !== 'plugin') {
          return false;
        }
        const shouldShow = matchesDescriptionQuery(item.agyDescription, value);
        return Boolean(item.alwaysShow) !== shouldShow;
      });
      if (needsUpdate) {
        refreshItems(value);
      }
    });

    qp.onDidAccept(() => {
      finish([...qp.selectedItems]);
      qp.hide();
    });

    qp.onDidTriggerButton(async (button) => {
      const action = button && button.agyHeaderAction;
      if (action === 'toggle-descriptions') {
        showSkillDescriptions = !showSkillDescriptions;
        qp.buttons = buildHeaderButtons();
        refreshItems(qp.value);
        try {
          await vscode.workspace
            .getConfiguration(CONFIG_SECTION)
            .update('showSkillDescriptions', showSkillDescriptions, vscode.ConfigurationTarget.Global);
        } catch (err) {
          console.error('Agy QuickPick config update error:', err);
        }
        return;
      }
      if (action === 'open-catalog') {
        finish(undefined);
        qp.hide();
        await openCatalogFolder();
      }
    });

    qp.onDidTriggerItemButton(async (event) => {
      const action = event.button && event.button.agyAction;
      const item = event.item;
      if (!action || !item) {
        return;
      }
      finish(undefined);
      qp.hide();
      if (action === 'edit-mcp' && item.agyCatalogPath) {
        await openMcpInCatalog(item.agyCatalogPath, item.agyId);
      } else if (action === 'open-skill-file' && item.agySkillDir) {
        await openSkillFile(item.agySkillDir);
      } else if (action === 'open-skill-folder' && item.agySkillDir) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(item.agySkillDir));
      } else if (action === 'open-plugin-manifest' && item.agyManifestPath) {
        await openPluginManifest(item.agyManifestPath);
      } else if (action === 'open-plugin-folder' && item.agyPluginDir) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(item.agyPluginDir));
      }
    });

    qp.onDidHide(() => {
      finish(undefined);
      qp.dispose();
    });

    qp.show();
  });
}

/**
 * Comando: selecciona MCPs desde el catálogo maestro, guarda sus IDs en workspaceState y los sincroniza al global.
 */
async function selectMcps() {
  const folder = await resolveWorkspaceFolder(t('Choose the workspace to configure MCPs'));
  if (!folder) {
    return;
  }

  const { catalogPath, globalConfigPath, pathFormat } = getGlobalPaths();
  const mcpState = await loadMcpState(folder, catalogPath);

  if (!mcpState.ok) {
    if (mcpState.reason === 'missing-catalog') {
      vscode.window.showErrorMessage(t('Master catalog not found at {0}.', catalogPath));
    } else {
      vscode.window.showErrorMessage(
        t('The file {0} does not contain a valid "mcpServers" object.', catalogPath)
      );
    }
    return;
  }

  if (mcpState.items.length === 0) {
    vscode.window.showInformationMessage(t('The master catalog has no MCP servers defined.'));
    return;
  }

  const selected = await showMultiQuickPickWithButtons(mcpState.items, {
    matchOnDescription: true,
    title: t('Agy QuickPick: Select Active MCPs'),
    placeHolder: t('Select active MCPs')
  });

  if (selected === undefined) {
    return;
  }

  const selectedNames = selected.map((item) => item.agyId);
  const { syncResult } = await saveMcpSelection(
    folder,
    selectedNames,
    mcpState.catalogServers,
    catalogPath,
    globalConfigPath,
    { pathFormat }
  );

  if (syncResult.error) {
    vscode.window.showWarningMessage(
      t(
        'Workspace profile saved, but global sync failed due to invalid JSON in {0}.',
        syncResult.invalidPath
      )
    );
    return;
  }

  if (syncResult.written) {
    const summary =
      selectedNames.length === 0
        ? t('0 MCPs')
        : t('{0} MCPs ({1})', selectedNames.length, selectedNames.join(', '));
    vscode.window.showInformationMessage(t('Active for this workspace: {0}.', summary));
    await reloadIdeWindow();
    return;
  }

  if (selectedNames.length === 0) {
    vscode.window.showInformationMessage(
      t('Workspace profile saved; global mcp_config.json was already empty (no changes).')
    );
  } else {
    vscode.window.showInformationMessage(
      t(
        'Workspace profile saved; global mcp_config.json was already up to date ({0} active MCPs): {1}.',
        selectedNames.length,
        selectedNames.join(', ')
      )
    );
  }
}

/**
 * Comando: selecciona skills desde el catálogo, guarda sus IDs en workspaceState y las sincroniza al global.
 */
async function selectSkills() {
  const folder = await resolveWorkspaceFolder(t('Choose the workspace to configure Skills'));
  if (!folder) {
    return;
  }

  const { skillsCatalogDir, globalSkillsConfigPath, pathFormat } = getGlobalPaths();
  const skillsState = await loadSkillsState(folder, skillsCatalogDir);

  if (!skillsState.ok) {
    vscode.window.showErrorMessage(
      t(
        'Skills catalog not found at {0}. Create it or run "Agy QuickPick: Move Skills Between Global and Catalog".',
        skillsCatalogDir
      )
    );
    return;
  }

  if (skillsState.items.length === 0) {
    vscode.window.showInformationMessage(
      t('No skills with SKILL.md found in {0}.', skillsCatalogDir)
    );
    return;
  }

  const selected = await showMultiQuickPickWithButtons(skillsState.items, {
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Select Active Skills'),
    placeHolder: t('Select active skills')
  });

  if (selected === undefined) {
    return;
  }

  const selectedDirNames = selected.map((item) => item.agyId);
  const { syncResult } = await saveSkillsSelection(
    folder,
    selectedDirNames,
    skillsCatalogDir,
    globalSkillsConfigPath,
    { pathFormat }
  );

  if (syncResult.error) {
    vscode.window.showWarningMessage(
      t(
        'Workspace profile saved, but global sync failed due to invalid JSON in {0}.',
        syncResult.invalidPath
      )
    );
    return;
  }

  if (syncResult.written) {
    const summary =
      selectedDirNames.length === 0
        ? t('0 skills')
        : t('{0} skills ({1})', selectedDirNames.length, selectedDirNames.join(', '));
    vscode.window.showInformationMessage(t('Active for this workspace: {0}.', summary));
    await reloadIdeWindow();
    return;
  }

  if (selectedDirNames.length === 0) {
    vscode.window.showInformationMessage(
      t('Workspace profile saved; global skills.json already had no catalog skills (no changes).')
    );
  } else {
    vscode.window.showInformationMessage(
      t(
        'Workspace profile saved; global skills.json was already up to date ({0} active skills): {1}.',
        selectedDirNames.length,
        selectedDirNames.join(', ')
      )
    );
  }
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

const DEFAULT_SECTION_ORDER = ['mcps', 'skills', 'plugins'];

/**
 * Resuelve el orden exacto de secciones para el QuickPick unificado.
 * Acepta un array ordenado (ej. ['plugins', 'skills', 'mcps']) y mantiene
 * retrocompatibilidad con valores string legacy ('mcpsFirst', 'skillsFirst', 'pluginsFirst').
 * Cualquier sección válida omitida se añade al final en el orden por defecto.
 * @param {any} rawOrder
 * @returns {Array<'mcps' | 'skills' | 'plugins'>}
 */
function resolveSectionOrder(rawOrder) {
  if (typeof rawOrder === 'string') {
    if (rawOrder === 'skillsFirst') {
      return ['skills', 'mcps', 'plugins'];
    }
    if (rawOrder === 'pluginsFirst') {
      return ['plugins', 'mcps', 'skills'];
    }
    if (rawOrder === 'mcpsFirst') {
      return [...DEFAULT_SECTION_ORDER];
    }
  }

  /** @type {Array<'mcps' | 'skills' | 'plugins'>} */
  const result = [];
  if (Array.isArray(rawOrder)) {
    for (const item of rawOrder) {
      if (typeof item !== 'string') {
        continue;
      }
      const normalized = item.trim().toLowerCase();
      if (
        DEFAULT_SECTION_ORDER.includes(normalized) &&
        !result.includes(normalized)
      ) {
        result.push(/** @type {'mcps' | 'skills' | 'plugins'} */ (normalized));
      }
    }
  }

  for (const section of DEFAULT_SECTION_ORDER) {
    if (!result.includes(section)) {
      result.push(/** @type {'mcps' | 'skills' | 'plugins'} */ (section));
    }
  }

  return result;
}

/**
 * Comando unificado: selecciona MCPs, Skills y Plugins en un solo QuickPick con separadores.
 */
async function selectContext() {
  const folder = await resolveWorkspaceFolder(
    t('Choose the workspace to configure MCPs, Skills and Plugins')
  );
  if (!folder) {
    return;
  }

  const {
    catalogPath,
    globalConfigPath,
    skillsCatalogDir,
    globalSkillsConfigPath,
    globalPluginsDir,
    pluginsCatalogDir,
    globalPluginsConfigPath,
    globalAntigravityConfigPath,
    pathFormat
  } = getGlobalPaths();
  const [mcpState, skillsState, pluginsState] = await Promise.all([
    loadMcpState(folder, catalogPath),
    loadSkillsState(folder, skillsCatalogDir),
    loadPluginsState(folder, globalPluginsDir, pluginsCatalogDir, globalAntigravityConfigPath)
  ]);

  const hasMcps = mcpState.ok && mcpState.items.length > 0;
  const hasSkills = skillsState.ok && skillsState.items.length > 0;
  const hasPlugins = pluginsState.ok && pluginsState.items.length > 0;

  if (!hasMcps && !hasSkills && !hasPlugins) {
    vscode.window.showWarningMessage(
      t(
        'No MCPs, skills or plugins found ({0} · {1} · {2}).',
        catalogPath,
        skillsCatalogDir,
        pluginsCatalogDir
      )
    );
    return;
  }

  const sectionOrder = vscode.workspace
    .getConfiguration(CONFIG_SECTION)
    .get('sectionOrder', DEFAULT_SECTION_ORDER);
  const orderedSections = resolveSectionOrder(sectionOrder);

  /** @type {any[]} */
  const combinedItems = [];
  for (const section of orderedSections) {
    if (section === 'mcps' && hasMcps) {
      combinedItems.push({
        label: 'MCPs',
        kind: vscode.QuickPickItemKind.Separator
      });
      combinedItems.push(...mcpState.items);
    } else if (section === 'skills' && hasSkills) {
      combinedItems.push({
        label: 'Skills',
        kind: vscode.QuickPickItemKind.Separator
      });
      combinedItems.push(...skillsState.items);
    } else if (section === 'plugins' && hasPlugins) {
      combinedItems.push({
        label: 'Plugins',
        kind: vscode.QuickPickItemKind.Separator
      });
      combinedItems.push(...pluginsState.items);
    }
  }

  const selected = await showMultiQuickPickWithButtons(combinedItems, {
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Select Active MCPs, Skills and Plugins'),
    placeHolder: t('Select active MCPs, Skills and Plugins')
  });

  if (selected === undefined) {
    return;
  }

  const selectedMcps = selected.filter((item) => item.agyType === 'mcp').map((item) => item.agyId);
  const selectedSkills = selected
    .filter((item) => item.agyType === 'skill')
    .map((item) => item.agyId);
  const selectedInstalledPlugins = selected
    .filter((item) => item.agyType === 'plugin' && item.agyPluginSource === 'installed')
    .map((item) => item.agyId);
  const selectedCatalogPlugins = selected
    .filter((item) => item.agyType === 'plugin' && item.agyPluginSource === 'catalog')
    .map((item) => item.agyId);
  const totalSelectedPlugins = selectedInstalledPlugins.length + selectedCatalogPlugins.length;

  let shouldReload = false;
  /** @type {string[]} */
  const syncErrorPaths = [];

  const saveOptions = { pathFormat };

  if (hasMcps) {
    const { syncResult } = await saveMcpSelection(
      folder,
      selectedMcps,
      mcpState.catalogServers,
      catalogPath,
      globalConfigPath,
      saveOptions
    );
    if (syncResult.error) {
      syncErrorPaths.push(syncResult.invalidPath);
    } else if (syncResult.written) {
      shouldReload = true;
    }
  }

  if (hasSkills) {
    const { syncResult } = await saveSkillsSelection(
      folder,
      selectedSkills,
      skillsCatalogDir,
      globalSkillsConfigPath,
      saveOptions
    );
    if (syncResult.error) {
      syncErrorPaths.push(syncResult.invalidPath);
    } else if (syncResult.written) {
      shouldReload = true;
    }
  }

  if (hasPlugins) {
    const { syncResult } = await savePluginsSelection(
      folder,
      selectedInstalledPlugins,
      selectedCatalogPlugins,
      pluginsState.installedPlugins.length > 0,
      globalPluginsConfigPath,
      globalAntigravityConfigPath,
      globalPluginsDir,
      pluginsCatalogDir,
      saveOptions
    );
    if (syncResult.error) {
      syncErrorPaths.push(syncResult.invalidPath);
    }
    if (syncResult.written) {
      shouldReload = true;
    }
  }

  if (syncErrorPaths.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Configuration saved, but global sync failed due to invalid JSON in: {0}.',
        syncErrorPaths.join(', ')
      )
    );
    if (shouldReload) {
      await reloadIdeWindow();
    }
    return;
  }

  const parts = [];
  if (hasMcps) {
    parts.push(t('{0} MCPs', selectedMcps.length));
  }
  if (hasSkills) {
    parts.push(t('{0} skills', selectedSkills.length));
  }
  if (hasPlugins) {
    parts.push(t('{0} plugins', totalSelectedPlugins));
  }

  if (shouldReload) {
    vscode.window.showInformationMessage(t('Active for this workspace: {0}.', parts.join(' · ')));
    await reloadIdeWindow();
    return;
  }

  vscode.window.showInformationMessage(t('No changes on disk ({0} active).', parts.join(' · ')));
}

/**
 * Comando auxiliar: mueve carpetas de skills entre ~/.gemini/config/skills (globales fijas)
 * y <catalogDir>/skills (seleccionables por proyecto).
 */
async function manageGlobalSkills() {
  const { globalSkillsDir, skillsCatalogDir, globalSkillsConfigPath, pathFormat } = getGlobalPaths();
  const [globalRes, catalogRes] = await Promise.all([
    listSkillsInDir(globalSkillsDir),
    listSkillsInDir(skillsCatalogDir)
  ]);

  const globalMap = new Map(globalRes.skills.map((skill) => [skill.dirName, skill]));
  const catalogMap = new Map(catalogRes.skills.map((skill) => [skill.dirName, skill]));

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
    const skill = inGlobal ? globalMap.get(dirName) : catalogMap.get(dirName);
    if (!skill) {
      continue;
    }
    items.push({
      label: `$(notebook) ${skill.name}`,
      description: inGlobal ? t('global (always active)') : t('catalog (per project)'),
      detail: skill.description || undefined,
      picked: inGlobal,
      dirName,
      wasGlobal: inGlobal
    });
  }

  if (collisions.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Skipped duplicate skills present in both global and catalog: {0}. Resolve them manually to avoid overwrites.',
        collisions.join(', ')
      )
    );
  }

  if (items.length === 0) {
    vscode.window.showInformationMessage(
      t('No movable skills found in {0} or {1}.', globalSkillsDir, skillsCatalogDir)
    );
    return;
  }

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Move Skills Between Global and Catalog'),
    placeHolder: t('Checked = global · Unchecked = catalog')
  });

  if (selected === undefined) {
    return;
  }

  const selectedSet = new Set(selected.map((item) => item.dirName));
  const toGlobal = items.filter((item) => !item.wasGlobal && selectedSet.has(item.dirName));
  const toCatalog = items.filter((item) => item.wasGlobal && !selectedSet.has(item.dirName));

  if (toGlobal.length === 0 && toCatalog.length === 0) {
    vscode.window.showInformationMessage(t('No changes in skill locations.'));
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
        path.join(skillsCatalogDir, item.dirName),
        path.join(globalSkillsDir, item.dirName)
      );
      movedToGlobal.push(item.dirName);
    } catch (err) {
      errors.push(`${item.dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  for (const item of toCatalog) {
    try {
      await moveDirectory(
        path.join(globalSkillsDir, item.dirName),
        path.join(skillsCatalogDir, item.dirName)
      );
      movedToCatalog.push(item.dirName);
    } catch (err) {
      errors.push(`${item.dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  if (errors.length > 0) {
    vscode.window.showErrorMessage(
      t('Some skills could not be moved: {0}', errors.join('; '))
    );
  }

  const summary = [];
  if (movedToGlobal.length > 0) {
    summary.push(t('to global ({0})', movedToGlobal.join(', ')));
  }
  if (movedToCatalog.length > 0) {
    summary.push(t('to catalog ({0})', movedToCatalog.join(', ')));
  }

  if (movedToGlobal.length > 0) {
    const movedGlobalSet = new Set(movedToGlobal);
    const workspacePaths = getOpenWorkspacePaths();
    for (const workspacePath of workspacePaths) {
      const currentProfile = getWorkspaceProfile(extensionWorkspaceState, workspacePath);
      const filteredSkills = currentProfile.skills.filter((dirName) => !movedGlobalSet.has(dirName));
      if (filteredSkills.length !== currentProfile.skills.length) {
        await setWorkspaceProfile(extensionWorkspaceState, workspacePath, {
          skills: filteredSkills
        });
      }
    }
    if (workspacePaths.length > 0) {
      await syncWorkspaceSkillsToGlobal(workspacePaths, globalSkillsConfigPath, skillsCatalogDir, {
        pathFormat,
        workspaceState: extensionWorkspaceState
      });
    }
  }

  if (summary.length > 0) {
    vscode.window.showInformationMessage(t('Skills moved: {0}.', summary.join(' · ')));
    await reloadIdeWindow();
  }
}

/**
 * Mueve carpetas de skills entre <workspace>/.agents/skills y el catálogo de skills,
 * actualizando el perfil de workspaceState y sincronizando ~/.gemini/config/skills.json.
 * @param {{ folder: vscode.WorkspaceFolder | string, toWorkspace: string[], toCatalog: string[], workspaceSkillsDir: string, skillsCatalogDir: string, globalSkillsConfigPath: string, pathFormat?: 'posix' | 'native', workspaceState?: vscode.Memento | null }} params
 * @returns {Promise<{ movedToWorkspace: string[], movedToCatalog: string[], errors: string[], syncResult?: Awaited<ReturnType<typeof syncWorkspaceSkillsToGlobal>> }>}
 */
async function applyWorkspaceSkillMoves({
  folder,
  toWorkspace,
  toCatalog,
  workspaceSkillsDir,
  skillsCatalogDir,
  globalSkillsConfigPath,
  pathFormat = DEFAULT_PATH_FORMAT,
  workspaceState = extensionWorkspaceState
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
        path.join(skillsCatalogDir, dirName),
        path.join(workspaceSkillsDir, dirName)
      );
      movedToWorkspace.push(dirName);
    } catch (err) {
      errors.push(`${dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  for (const dirName of toCatalog) {
    try {
      await moveDirectory(
        path.join(workspaceSkillsDir, dirName),
        path.join(skillsCatalogDir, dirName)
      );
      movedToCatalog.push(dirName);
    } catch (err) {
      errors.push(`${dirName}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  let syncResult;
  if (movedToWorkspace.length > 0 || movedToCatalog.length > 0) {
    const currentProfile = getWorkspaceProfile(workspaceState, folder);
    const nextSkills = new Set(currentProfile.skills);
    for (const dirName of movedToWorkspace) {
      nextSkills.delete(dirName);
    }
    for (const dirName of movedToCatalog) {
      nextSkills.add(dirName);
    }
    await setWorkspaceProfile(workspaceState, folder, {
      skills: Array.from(nextSkills)
    });

    const syncPaths = getOpenWorkspacePaths(folder);
    syncResult = await syncWorkspaceSkillsToGlobal(
      syncPaths,
      globalSkillsConfigPath,
      skillsCatalogDir,
      { pathFormat, workspaceState }
    );
  }

  return { movedToWorkspace, movedToCatalog, errors, syncResult };
}

/**
 * Comando auxiliar: mueve carpetas de skills entre <workspace>/.agents/skills (locales al proyecto)
 * y <catalogDir>/skills (catálogo reutilizable).
 */
async function manageWorkspaceSkills() {
  const folder = await resolveWorkspaceFolder(t('Choose the workspace to move skills'));
  if (!folder) {
    return;
  }

  const {
    globalSkillsDir,
    skillsCatalogDir,
    globalSkillsConfigPath,
    projectConfigDir,
    pathFormat
  } = getGlobalPaths();
  const workspacePath = getWorkspacePath(folder);
  const workspaceSkillsDir = path.join(
    resolveFsPath(projectConfigDir || DEFAULT_PROJECT_CONFIG_DIR, workspacePath),
    'skills'
  );

  const [workspaceRes, catalogRes, globalRes] = await Promise.all([
    listSkillsInDir(workspaceSkillsDir),
    listSkillsInDir(skillsCatalogDir),
    listSkillsInDir(globalSkillsDir)
  ]);

  const workspaceMap = new Map(workspaceRes.skills.map((skill) => [skill.dirName, skill]));
  const catalogMap = new Map(catalogRes.skills.map((skill) => [skill.dirName, skill]));
  const globalSet = new Set(
    globalRes.skills.map((skill) =>
      process.platform === 'win32' ? skill.dirName.toLowerCase() : skill.dirName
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
    const skill = inWorkspace ? workspaceMap.get(dirName) : catalogMap.get(dirName);
    if (!skill) {
      continue;
    }
    items.push({
      label: `$(notebook) ${skill.name}`,
      description: inWorkspace ? t('workspace (local to project)') : t('catalog (per project)'),
      detail: skill.description || undefined,
      picked: inWorkspace,
      dirName,
      wasWorkspace: inWorkspace
    });
  }

  if (collisions.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Skipped duplicate skills present in both workspace and catalog: {0}. Resolve them manually to avoid overwrites.',
        collisions.join(', ')
      )
    );
  }

  if (globalCollisions.length > 0) {
    vscode.window.showWarningMessage(
      t(
        'Skipped workspace skills that already exist in global: {0}. Resolve them manually to avoid duplicates.',
        globalCollisions.join(', ')
      )
    );
  }

  if (items.length === 0) {
    vscode.window.showInformationMessage(
      t('No movable skills found in {0} or {1}.', workspaceSkillsDir, skillsCatalogDir)
    );
    return;
  }

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
    title: t('Agy QuickPick: Move Skills Between Workspace and Catalog'),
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
    vscode.window.showInformationMessage(t('No changes in skill locations.'));
    return;
  }

  const { movedToWorkspace, movedToCatalog, errors } = await applyWorkspaceSkillMoves({
    folder,
    toWorkspace,
    toCatalog,
    workspaceSkillsDir,
    skillsCatalogDir,
    globalSkillsConfigPath,
    pathFormat
  });

  if (errors.length > 0) {
    vscode.window.showErrorMessage(
      t('Some skills could not be moved: {0}', errors.join('; '))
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
    vscode.window.showInformationMessage(t('Skills moved: {0}.', summary.join(' · ')));
    await reloadIdeWindow();
  }
}

/**
 * Determina el mejor objetivo dentro del catálogo para revelar en el explorador del SO
 * de modo que se abra directamente la carpeta del catálogo (sin errores de URL file:// en Windows/tildes).
 * @param {string} catalogDir
 * @param {string} catalogPath
 * @param {string} skillsCatalogDir
 * @returns {Promise<string>}
 */
async function resolveCatalogRevealTarget(catalogDir, catalogPath, skillsCatalogDir) {
  const normCatalogDir = normalizeConfigPath(catalogDir);
  const isInsideCatalogDir = (candidatePath) =>
    normalizeConfigPath(path.dirname(candidatePath)) === normCatalogDir;

  if (isInsideCatalogDir(catalogPath) && (await pathExists(catalogPath))) {
    return catalogPath;
  }
  if (isInsideCatalogDir(skillsCatalogDir) && (await pathExists(skillsCatalogDir))) {
    return skillsCatalogDir;
  }
  return catalogDir;
}

/**
 * Devuelve la ruta del catálogo legado v1.x (~/agy-quickpick) solo cuando el usuario está usando
 * el almacenamiento por defecto (sin catalogDir personalizado).
 * @returns {string | undefined}
 */
function getLegacyCatalogDirIfApplicable() {
  const settings = getExtensionSettings();
  if (settings.catalogDir) {
    return undefined;
  }
  return path.join(os.homedir(), 'agy-quickpick');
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

/**
 * Comando: abre la carpeta del catálogo en el explorador de archivos del sistema,
 * asegurando primero que el directorio y los catálogos (mcp_config.json, skills/ y plugins/) estén inicializados.
 */
async function openCatalogFolder() {
  const {
    catalogDir,
    catalogPath,
    globalConfigPath,
    skillsCatalogDir,
    pluginsCatalogDir,
    globalSkillsDir,
    globalPluginsDir
  } = getGlobalPaths();
  await initializeCatalogPaths({
    catalogDir,
    catalogPath,
    globalConfigPath,
    skillsCatalogDir,
    pluginsCatalogDir,
    globalSkillsDir,
    globalPluginsDir,
    legacyCatalogDir: getLegacyCatalogDirIfApplicable()
  });
  const opened = await openDirectoryInOs(catalogDir);
  if (!opened) {
    const targetPath = await resolveCatalogRevealTarget(catalogDir, catalogPath, skillsCatalogDir);
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(targetPath));
  }
}

/**
 * Ejecuta la inicialización segura del catálogo y muestra acciones de onboarding si se creó o migró algo nuevo.
 * @param {{ interactive?: boolean }} [options]
 */
async function runInitializeCatalog(options = {}) {
  const { interactive = false } = options;
  const {
    catalogDir,
    catalogPath,
    globalConfigPath,
    skillsCatalogDir,
    pluginsCatalogDir,
    globalSkillsDir,
    globalPluginsDir,
    pathFormat
  } = getGlobalPaths();
  const result = await initializeCatalogPaths({
    catalogDir,
    catalogPath,
    globalConfigPath,
    skillsCatalogDir,
    pluginsCatalogDir,
    globalSkillsDir,
    globalPluginsDir,
    legacyCatalogDir: getLegacyCatalogDirIfApplicable()
  });

  const selectActionLabel = t('Select Active MCPs, Skills and Plugins');
  const moveSkillsActionLabel = t('Move Skills to Catalog');
  const openCatalogActionLabel = t('Open Catalog Folder');

  const handleAction = async (choice) => {
    if (choice === selectActionLabel) {
      await selectContext();
    } else if (choice === moveSkillsActionLabel) {
      await manageGlobalSkills();
    } else if (choice === openCatalogActionLabel) {
      await openCatalogFolder();
    }
  };

  if (result.alreadyInitialized) {
    if (interactive) {
      if (result.globalMcpInvalidJson) {
        vscode.window.showWarningMessage(
          t(
            'Could not import MCPs from {0} because it contains invalid JSON.',
            formatConfigPath(globalConfigPath, pathFormat)
          )
        );
      }
      if (result.catalogMcpInvalidJson) {
        vscode.window.showWarningMessage(
          t(
            'Could not update {0} because it contains invalid JSON.',
            formatConfigPath(catalogPath, pathFormat)
          )
        );
      }
      const choice = await vscode.window.showInformationMessage(
        t(
          'Catalog was already initialized ({0} · {1}).',
          formatConfigPath(catalogPath, pathFormat),
          formatConfigPath(skillsCatalogDir, pathFormat)
        ),
        selectActionLabel,
        moveSkillsActionLabel,
        openCatalogActionLabel
      );
      await handleAction(choice);
    }
    return result;
  }

  const details = [];
  if (result.migratedFromLegacy) {
    const migratedParts = [];
    if (result.migratedMcpNames.length > 0) {
      migratedParts.push(t('{0} MCPs', result.migratedMcpNames.length));
    }
    if (result.migratedSkillNames.length > 0) {
      migratedParts.push(t('{0} skills', result.migratedSkillNames.length));
    }
    details.push(t('migrated {0} from ~/agy-quickpick', migratedParts.join(t(' and '))));
  }
  if (result.createdCatalogFile && !result.migratedFromLegacy) {
    if (result.importedMcpNames.length > 0) {
      details.push(
        t(
          'imported {0} MCPs into the catalog ({1})',
          result.importedMcpNames.length,
          result.importedMcpNames.join(', ')
        )
      );
    } else {
      details.push(t('created the MCP catalog'));
    }
  } else if (result.mergedCatalogFile) {
    details.push(
      t(
        'imported {0} new MCPs into the catalog ({1})',
        result.importedMcpNames.length,
        result.importedMcpNames.join(', ')
      )
    );
  }
  if (result.createdSkillsDir && result.migratedSkillNames.length === 0) {
    details.push(
      t('created the skills folder at {0}', formatConfigPath(skillsCatalogDir, pathFormat))
    );
  }
  if (result.createdPluginsDir && result.migratedPluginNames.length === 0 && pluginsCatalogDir) {
    details.push(
      t('created the plugins folder at {0}', formatConfigPath(pluginsCatalogDir, pathFormat))
    );
  }

  if (result.globalMcpInvalidJson) {
    if (result.createdCatalogFile) {
      vscode.window.showWarningMessage(
        t(
          'Could not import MCPs from {0} because it contains invalid JSON; created an empty catalog.',
          formatConfigPath(globalConfigPath, pathFormat)
        )
      );
    } else if (interactive) {
      vscode.window.showWarningMessage(
        t(
          'Could not import MCPs from {0} because it contains invalid JSON.',
          formatConfigPath(globalConfigPath, pathFormat)
        )
      );
    }
  }
  if (result.catalogMcpInvalidJson && interactive) {
    vscode.window.showWarningMessage(
      t(
        'Could not update {0} because it contains invalid JSON.',
        formatConfigPath(catalogPath, pathFormat)
      )
    );
  }

  const message =
    result.createdCatalogFile || result.createdSkillsDir || result.createdPluginsDir
      ? t('Agy QuickPick initialized: {0}.', details.join(t(' and ')))
      : t('Agy QuickPick catalog updated: {0}.', details.join(t(' and ')));
  if (interactive) {
    const choice = await vscode.window.showInformationMessage(
      message,
      selectActionLabel,
      moveSkillsActionLabel,
      openCatalogActionLabel
    );
    await handleAction(choice);
  } else {
    vscode.window
      .showInformationMessage(
        message,
        selectActionLabel,
        moveSkillsActionLabel,
        openCatalogActionLabel
      )
      .then(handleAction, (err) => {
        console.error('Agy QuickPick onboarding action error:', err);
      });
  }

  return result;
}

/**
 * Registra comandos y sincroniza automáticamente el perfil del workspace al iniciar, cambiar carpetas o enfocar la ventana.
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  extensionWorkspaceState = context.workspaceState;
  extensionGlobalStoragePath =
    context.globalStorageUri && context.globalStorageUri.fsPath
      ? context.globalStorageUri.fsPath
      : '';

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
  extensionWorkspaceState = null;
  extensionGlobalStoragePath = '';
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
  DEFAULT_SECTION_ORDER,
  resolveSectionOrder
};

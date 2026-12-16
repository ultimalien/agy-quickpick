'use strict';

const vscode = require('vscode');
const fs = require('fs/promises');
const path = require('path');
const { CONFIG_SECTION, DEFAULT_PATH_FORMAT } = require('./constants');
const {
  formatConfigPath,
  isPlainObject,
  readJsonFile,
  writeJsonIfChanged,
  normalizeConfigPath
} = require('./fsUtils');
const {
  t,
  getOpenWorkspacePaths
} = require('./vscodeUtils');
const {
  getExtensionWorkspaceState,
  getWorkspaceProfile,
  setWorkspaceProfile
} = require('./workspaceState');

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
  const workspaceState = options.workspaceState || getExtensionWorkspaceState();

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
 * Carga el estado de skills desde el catálogo de skills y el perfil en workspaceState.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string} skillsCatalogDir
 * @param {vscode.Memento | null} [workspaceState]
 */
async function loadSkillsState(folder, skillsCatalogDir, workspaceState = getExtensionWorkspaceState()) {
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
  const workspaceState = options.workspaceState || getExtensionWorkspaceState();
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

module.exports = {
  unquoteYamlValue,
  parseSkillFrontmatter,
  listSkillsInDir,
  listSkillEntryNames,
  isSkillsCatalogPath,
  buildNextSkillsConfig,
  syncWorkspaceSkillsToGlobal,
  loadSkillsState,
  saveSkillsSelection
};

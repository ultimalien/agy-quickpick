'use strict';

const { WORKSPACE_PROFILES_KEY } = require('./constants');
const { formatConfigPath, isPlainObject } = require('./fsUtils');
const { getWorkspacePath } = require('./vscodeUtils');

/** @type {import('vscode').Memento | null} */
let extensionWorkspaceState = null;

/**
 * @returns {import('vscode').Memento | null}
 */
function getExtensionWorkspaceState() {
  return extensionWorkspaceState;
}

/**
 * @param {import('vscode').Memento | null} state
 */
function setExtensionWorkspaceState(state) {
  extensionWorkspaceState = state || null;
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

module.exports = {
  getExtensionWorkspaceState,
  setExtensionWorkspaceState,
  normalizeWorkspaceKey,
  sanitizeIdList,
  getWorkspaceProfile,
  setWorkspaceProfile
};

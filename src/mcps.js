'use strict';

const vscode = require('vscode');
const {
  DEFAULT_PATH_FORMAT,
  WORKSPACE_TOKEN,
  DIR_RESTRICTION_FLAGS
} = require('./constants');
const {
  formatConfigPath,
  isPlainObject,
  readJsonFile,
  writeJsonIfChanged
} = require('./fsUtils');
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
  const workspaceState = options.workspaceState || getExtensionWorkspaceState();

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
 * Carga el estado de MCPs del catálogo maestro y del perfil en workspaceState.
 * @param {vscode.WorkspaceFolder} folder
 * @param {string} catalogPath
 * @param {vscode.Memento | null} [workspaceState]
 */
async function loadMcpState(folder, catalogPath, workspaceState = getExtensionWorkspaceState()) {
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
  const workspaceState = options.workspaceState || getExtensionWorkspaceState();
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

module.exports = {
  formatServerDescription,
  expandWorkspaceToken,
  resolveArgs,
  applyWorkspacePath,
  syncWorkspaceMcpsToGlobal,
  loadMcpState,
  saveMcpSelection,
  selectMcps
};

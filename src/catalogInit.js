'use strict';

const vscode = require('vscode');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const {
  formatConfigPath,
  isPlainObject,
  readJsonFile,
  writeJsonIfChanged,
  normalizeConfigPath,
  pathExists
} = require('./fsUtils');
const {
  t,
  getExtensionSettings,
  getGlobalPaths,
  getOpenWorkspacePaths,
  reloadIdeWindow,
  openDirectoryInOs
} = require('./vscodeUtils');
const { getExtensionWorkspaceState } = require('./workspaceState');
const { syncWorkspaceMcpsToGlobal } = require('./mcps');
const { listSkillEntryNames, syncWorkspaceSkillsToGlobal } = require('./skills');
const { manageGlobalSkills } = require('./skillsCommands');
const { syncWorkspacePluginsToGlobal } = require('./plugins');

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
  const syncOptions = { pathFormat, workspaceState: getExtensionWorkspaceState() };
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
      await vscode.commands.executeCommand('agy-quickpick.selectContext');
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

module.exports = {
  copyCatalogIfTargetEmpty,
  initializeCatalogPaths,
  syncCurrentWorkspace,
  resolveCatalogRevealTarget,
  getLegacyCatalogDirIfApplicable,
  openCatalogFolder,
  runInitializeCatalog
};

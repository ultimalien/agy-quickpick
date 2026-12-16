'use strict';

const vscode = require('vscode');
const { CONFIG_SECTION, DEFAULT_SECTION_ORDER } = require('./constants');
const {
  t,
  getGlobalPaths,
  resolveWorkspaceFolder,
  reloadIdeWindow
} = require('./vscodeUtils');
const { showMultiQuickPickWithButtons, resolveSectionOrder } = require('./quickpick');
const { loadMcpState, saveMcpSelection } = require('./mcps');
const { loadSkillsState, saveSkillsSelection } = require('./skills');
const { loadPluginsState, savePluginsSelection } = require('./plugins');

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

module.exports = {
  selectContext
};

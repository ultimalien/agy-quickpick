'use strict';

const vscode = require('vscode');
const path = require('path');
const { CONFIG_SECTION, DEFAULT_SECTION_ORDER } = require('./constants');
const { t } = require('./vscodeUtils');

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
        await vscode.commands.executeCommand('agy-quickpick.openCatalogFolder');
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

module.exports = {
  openPluginManifest,
  openMcpInCatalog,
  openSkillFile,
  matchesDescriptionQuery,
  showMultiQuickPickWithButtons,
  resolveSectionOrder
};

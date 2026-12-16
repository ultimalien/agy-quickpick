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
  listSkillsInDir,
  syncWorkspaceSkillsToGlobal,
  loadSkillsState,
  saveSkillsSelection
} = require('./skills');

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
      const currentProfile = getWorkspaceProfile(getExtensionWorkspaceState(), workspacePath);
      const filteredSkills = currentProfile.skills.filter((dirName) => !movedGlobalSet.has(dirName));
      if (filteredSkills.length !== currentProfile.skills.length) {
        await setWorkspaceProfile(getExtensionWorkspaceState(), workspacePath, {
          skills: filteredSkills
        });
      }
    }
    if (workspacePaths.length > 0) {
      await syncWorkspaceSkillsToGlobal(workspacePaths, globalSkillsConfigPath, skillsCatalogDir, {
        pathFormat,
        workspaceState: getExtensionWorkspaceState()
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

module.exports = {
  selectSkills,
  manageGlobalSkills,
  applyWorkspaceSkillMoves,
  manageWorkspaceSkills
};

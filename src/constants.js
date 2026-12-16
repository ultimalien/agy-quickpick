'use strict';

const path = require('path');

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
const PLUGIN_MANIFEST_CANDIDATES = [
  'plugin.json',
  path.join('.antigravity-plugin', 'plugin.json'),
  path.join('.gemini-plugin', 'plugin.json')
];
const DEFAULT_SECTION_ORDER = ['mcps', 'skills', 'plugins'];

module.exports = {
  CONFIG_SECTION,
  WORKSPACE_PROFILES_KEY,
  DEFAULT_GLOBAL_CONFIG_DIR,
  DEFAULT_PROJECT_CONFIG_DIR,
  DEFAULT_PATH_FORMAT,
  WORKSPACE_TOKEN,
  USER_HOME_TOKEN,
  DIR_RESTRICTION_FLAGS,
  PLUGIN_MANIFEST_CANDIDATES,
  DEFAULT_SECTION_ORDER
};

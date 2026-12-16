'use strict';

const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { DEFAULT_PATH_FORMAT, USER_HOME_TOKEN } = require('./constants');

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
 * Normaliza una ruta de entrada de skills.json expandiendo home tokens y resolviendo separadores para comparación.
 * @param {string} entryPath
 * @returns {string}
 */
function normalizeConfigPath(entryPath) {
  const resolved = resolveFsPath(entryPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

module.exports = {
  expandHomeTokens,
  normalizeDriveLetter,
  resolveFsPath,
  formatConfigPath,
  isPlainObject,
  readJsonFile,
  writeJsonIfChanged,
  normalizeConfigPath,
  writeJsonAtomicIfChanged,
  stripJsoncCommentsAndTrailingCommas,
  removeDirectorySafely,
  moveDirectory,
  pathExists
};

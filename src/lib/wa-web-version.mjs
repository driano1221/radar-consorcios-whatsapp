import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const filename = 'accepted-web-version.json';
const valid = (value) => Array.isArray(value) && value.length === 3 &&
  value.every((part) => Number.isSafeInteger(part) && part >= 0) && value[2] > 0;

export async function readAcceptedWebVersion(authDir) {
  if (!authDir) return undefined;
  try {
    const version = JSON.parse(await readFile(path.join(authDir, filename), 'utf8'));
    if (valid(version)) return version;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      console.warn('Não foi possível ler a versão de conexão guardada.');
    }
  }
  return undefined;
}

export async function rememberWebVersion(authDir, version) {
  if (!valid(version)) return;
  const file = path.join(authDir, filename);
  if ((await readAcceptedWebVersion(authDir))?.join('.') === version.join('.')) return;
  try {
    await writeFile(file + '.tmp', JSON.stringify(version) + '\n');
    await rename(file + '.tmp', file);
  } catch {
    console.warn('Não foi possível guardar a versão de conexão aceita.');
  }
}

// Never retry the same rejected version or accept the library's failed-fetch fallback.
export async function findDifferentWebVersion(rejected, ...sources) {
  for (const source of sources) {
    let timer;
    try {
      const result = await Promise.race([source(), new Promise((resolve) => {
        timer = setTimeout(resolve, 8000);
      })]);
      if (result?.isLatest && valid(result.version) && result.version.join('.') !== rejected?.join('.')) {
        return result.version;
      }
    } catch {
      // Try the next source if this one is unavailable.
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}

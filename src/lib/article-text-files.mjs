import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const legacy = 'textos-artigos.ndjson';
const index = 'textos-artigos.partes.json';
const partPattern = /^textos-artigos\.[a-f0-9]{64}\.ndjson$/;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const parseRows = (contents) => contents.split(/\r?\n/).filter(Boolean).map(JSON.parse);

export const isArticleTextFile = (name) => name === legacy || name === index || partPattern.test(name);

export async function readArticleTexts(directory) {
  let parts;
  try {
    parts = JSON.parse(await readFile(path.join(directory, index), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try { return parseRows(await readFile(path.join(directory, legacy), 'utf8')); }
    catch (legacyError) { if (legacyError.code === 'ENOENT') return []; throw legacyError; }
  }
  if (!Array.isArray(parts) || new Set(parts).size !== parts.length ||
      !parts.every((name) => typeof name === 'string' && partPattern.test(name))) {
    throw new Error('Índice de partes da íntegra inválido.');
  }
  const rows = [];
  for (const name of parts) {
    const content = await readFile(path.join(directory, name), 'utf8');
    if (name !== `textos-artigos.${hash(content)}.ndjson`) throw new Error(`Parte da íntegra alterada: ${name}`);
    for (const row of parseRows(content)) rows.push(row);
  }
  return rows;
}

async function atomicWrite(file, contents) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, contents, 'utf8');
  await rename(temp, file);
}

// Writers share the serialized workflow. The index switches only after every
// immutable part exists, so an interrupted write leaves the old snapshot readable.
export async function writeArticleTexts(directory, rows, maxBytes = 24 * 1024 * 1024) {
  await mkdir(directory, { recursive: true });
  const previous = new Set(await readdir(directory));
  const parts = [];
  let lines = [], bytes = 0;
  const flush = async () => {
    const data = lines.join('');
    const name = `textos-artigos.${hash(data)}.ndjson`;
    if (parts.includes(name)) throw new Error('Partes idênticas no acervo de íntegras.');
    if (!previous.has(name)) await atomicWrite(path.join(directory, name), data);
    parts.push(name);
    lines = [];
    bytes = 0;
  };
  for (const row of rows) {
    const line = `${JSON.stringify(row)}\n`;
    const size = Buffer.byteLength(line);
    if (size > maxBytes) throw new Error('Uma íntegra excede o limite de uma parte do acervo.');
    if (bytes + size > maxBytes) await flush();
    lines.push(line);
    bytes += size;
  }
  if (lines.length) await flush();
  await atomicWrite(path.join(directory, index), `${JSON.stringify(parts, null, 2)}\n`);
  const keep = new Set(parts);
  for (const old of previous) {
    if (old === legacy || (partPattern.test(old) && !keep.has(old))) await rm(path.join(directory, old));
  }
  return parts;
}

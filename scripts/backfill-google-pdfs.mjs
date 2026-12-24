import { readArticleTexts } from '../src/lib/article-text-files.mjs';
// Recupera PDFs descobertos por Google News e guarda prova curta por página.
// Não conclui eventos, não altera decisões editoriais e não envia mensagens.
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import googleNewsDecoder from 'google-news-url-decoder';
import { loadCatalog, saveCatalog } from '../src/lib/catalog.mjs';
import {persistArticleTexts,redactPublicText} from '../src/lib/article-text-store.mjs';
import {reprocessTriage,upgradeLegacyTriage} from './reprocess-triage.mjs';
import {pdfRecoveryDue,recoveryAttempt,attachRecoveredText} from '../src/lib/recovery-policy.mjs';
import {loadOriginalTriage} from '../src/lib/simple-triage.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, 'data', 'catalogo');
const output = path.join(directory, 'recuperacao-pdf-google.ndjson');
const apply = process.argv.includes('--apply');
const retryFailed = process.argv.includes('--retry-failed');
const requestedIds=(process.argv.find(arg=>arg.startsWith('--ids='))?.slice(6)||'').split(',').filter(Boolean);
if(requestedIds.some(id=>!/^[a-f0-9]{64}$/.test(id)))throw new Error('IDs inválidos');
const limit = Math.min(30, Math.max(1, Number(process.argv.find((value) => value.startsWith('--limit='))?.split('=')[1] || 15)));
const { GoogleDecoder } = googleNewsDecoder;
const decoder = new GoogleDecoder();
const records = await loadCatalog(path.join(directory, 'arquivo-coletas.ndjson'));
const reviews = (await readFile(path.join(directory, 'revisoes-eventos.ndjson'), 'utf8'))
  .split(/\r?\n/).filter(Boolean).map(JSON.parse);
const reviewedIds = new Set(reviews.map((row) => row.documento_id));
const fullTextIds = new Set((await readArticleTexts(directory)).map(r=>r.documento_id));
let previous = [];
try { previous = (await readFile(output, 'utf8')).split(/\r?\n/).filter(Boolean).map(JSON.parse); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const existing = new Map(previous.map((row) => [row.documento_id, row]));

function publicUrl(raw) {
  try {
    const value = new URL(raw);
    if (!['http:', 'https:'].includes(value.protocol)) return '';
    const host = value.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost') ||
      /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|\[?::1\]?$|fc|fd|fe80)/.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return '';
    return value.href;
  } catch { return ''; }
}

async function fetchPdf(url) {
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { 'user-agent': 'RadarConsorciosIPEA/0.3 (+pesquisa acadêmica)', accept: 'application/pdf' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      current = publicUrl(new URL(response.headers.get('location') || '', current).href);
      if (!current) throw new Error('redirecionamento_inseguro');
      continue;
    }
    if (!response.ok) throw new Error(`http_${response.status}`);
    if (Number(response.headers.get('content-length') || 0) > 25 * 1024 * 1024) throw new Error('pdf_grande_demais');
    const chunks = []; let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 25 * 1024 * 1024) throw new Error('pdf_grande_demais');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.subarray(0, 5).toString() !== '%PDF-') throw new Error('resposta_nao_pdf');
    return { buffer, url: current };
  }
  throw new Error('redirecionamentos_demais');
}

const selected = [...records.values()].filter(row=>pdfRecoveryDue(row,{requestedIds,hasText:fullTextIds.has(row.id),
  reviewed:reviewedIds.has(row.id),previous:existing.get(row.id),retryFailed}))
  .sort((a,b)=>Number(b.decisao_base==='processando')-Number(a.decisao_base==='processando')||
    (a.article_next_attempt_at||existing.get(a.id)?.tentado_em||a.primeira_coleta||'')
      .localeCompare(b.article_next_attempt_at||existing.get(b.id)?.tentado_em||b.primeira_coleta||''))
  .slice(0, limit);
import {autoOcr} from '../src/lib/collection-window.mjs';
let remainingPages=20;
const results = [];
for (const [index, row] of selected.entries()) {
  const result = { documento_id: row.id, url: row.url, url_pdf: '',
    situacao: '', paginas: 0, trechos: [], paginas_ocr_pendente: [],
    tentado_em: new Date().toISOString(), tentativas: Number(existing.get(row.id)?.tentativas || 0) + 1 };
  let temporary = '';
  try {
    const direct = row.article_resolved_url || row.article_url || '';
    const decoded = !direct && /^https:\/\/news\.google\.com\//.test(row.url) ? await decoder.decode(row.url) : null;
    const target = publicUrl(direct || decoded?.decoded_url || row.url);
    if (!target || new URL(target).hostname === 'news.google.com') throw new Error('google_news_nao_resolvido');
    const pdf = await fetchPdf(target);
    result.url_pdf = pdf.url;
    temporary = await mkdtemp(path.join(tmpdir(), 'radar-google-pdf-'));
    const pdfFile = path.join(temporary, 'source.pdf');
    await writeFile(pdfFile, pdf.buffer);
    const { stdout } = await execFileAsync('python', [path.join(root, 'scripts', 'pdf-page-evidence.py'), pdfFile, '--full-text'],
      { cwd: root, timeout: 180000, maxBuffer: 5 * 1024 * 1024 });
    let {texto_integral, ...pageEvidence} = JSON.parse(stdout);
    Object.assign(result, pageEvidence);
    let reader='pdf_integral_por_pagina';
    if(autoOcr(row,requestedIds.length,result.paginas_ocr_pendente,remainingPages)) {
      remainingPages-=result.paginas_ocr_pendente.length;
      const {stdout:ocrOutput}=await execFileAsync('python',[path.join(root,'scripts/extract-public-pdf.py'),pdfFile,'--ocr','--large',
        '--force-ocr-pages='+result.paginas_ocr_pendente.join(',')],{cwd:root,timeout:180000,maxBuffer:8*1024*1024});
      const ocr=JSON.parse(ocrOutput);
      result.paginas_ocr_pendente=ocr.paginas_pendentes;
      result.pdf_sha256=ocr.pdf_sha256;result.ocr_paginas=ocr.ocr_paginas;
      if(ocr.completo&&!ocr.paginas_pendentes.length) {
        texto_integral=redactPublicText(ocr.paginas.map(p=>`[Página ${p.pagina}]\n${p.texto}`).join('\n\n'));
        reader='pdf_paginas_ocr_seletivo';
        // Trechos da camada de texto original não incluem as páginas digitalizadas.
        for(const p of ocr.paginas) {
          if(p.leitor!=='tesseract_por') continue;
          const text=redactPublicText(p.texto);
          const at=text.search(/cons[oó]rci|rateio|protocolo de inten/i);
          if(at>=0) result.trechos.push({pagina:p.pagina,coluna:'OCR',texto:text.slice(Math.max(0,at-100),at+230)});
        }
      }
    }
    if (apply && texto_integral) await persistArticleTexts(directory, [{url:row.url,articleUrl:pdf.url,
      rawText:texto_integral,articleReader:reader,contentProvenance:'pagina_original'}]);
    result.situacao = result.trechos.length ? 'trechos por página recuperados'
      : result.paginas_ocr_pendente.length ? 'ocr_pendente' : 'sem menção textual';
    console.log(`[pdf ${index + 1}/${selected.length}] ${row.id.slice(0, 8)}: ${result.situacao}; ${result.trechos.length} trechos`);
  } catch (error) {
    result.situacao = /pdf_grande_demais|PDF acima do limite|PDF acima de \d+ p[aá]ginas/.test(error.message+' '+(error.stderr||''))
      ?'limite_pdf':`falha: ${error.message.slice(0, 140)}`;
    console.log(`[pdf ${index + 1}/${selected.length}] ${row.id.slice(0, 8)}: ${result.situacao}`);
  } finally {
    if (temporary) {
      await unlink(path.join(temporary, 'source.pdf')).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(temporary);
    }
  }
  results.push(result);
  if (apply) records.set(row.id, recoveryAttempt(row,{now:result.tentado_em,
    resolvedUrl:result.url_pdf||'',reason:result.situacao==='trechos por página recuperados'&&!result.paginas_ocr_pendente.length?'':
      result.paginas_ocr_pendente.length?'ocr_pendente':result.situacao}));
}
console.log(`[pdf] ${selected.length} documento(s) selecionado(s); ${results.filter((row) => row.trechos.length).length} com trechos recuperados.`);
if (apply && results.length) {
  for (const row of results) existing.set(row.documento_id, row);
  await writeFile(output, [...existing.values()].map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  const state=JSON.parse(await readFile(path.join(root,'state/news-state.json'),'utf8'));
  const texts=(await readArticleTexts(directory));
  for(const text of texts)if(selected.some(row=>row.id===text.documento_id))
    records.set(text.documento_id,attachRecoveredText(records.get(text.documento_id),text));
  await saveCatalog(directory, records);
  await reprocessTriage(directory,{state,apply:true});
  for(const id of (await loadOriginalTriage(directory)).keys())reviewedIds.add(id);
  await upgradeLegacyTriage(directory,records,state,reviewedIds);
  await saveCatalog(directory,records);
  console.log('[pdf] Provas por página e triagem salvas; nenhuma mensagem enviada.');
}

import { createHttpAudit } from '../src/lib/http-audit.mjs';
import { mkdir, appendFile } from 'node:fs/promises';
import { planRecovery } from '../src/lib/recovery-queue.mjs';
import { readArticleTexts, writeArticleTexts } from '../src/lib/article-text-files.mjs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import {readAmmBatch,cdnPermission} from '../src/lib/amm-batches.mjs';
import {hostRecovery} from '../src/lib/host-recovery.mjs';
import {browserReader} from '../src/lib/public-render.mjs';
import {archiveOptions} from '../src/lib/recovery-readers.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, saveCatalog } from '../src/lib/catalog.mjs';
import { recoveredSuggestion } from '../src/lib/recovered-suggestion.mjs';
import { enrichArticles, lacksArticleText } from '../src/lib/article-enrichment.mjs';
import { redactPublicText } from '../src/lib/article-text-store.mjs';
import { contentQuality } from './build-dashboard.mjs';
import { recoveryDue, recoveryAttempt, attachRecoveredText, isRecoveryLead, checkpointRecoveryFailure, restoreRecoveryFailures } from '../src/lib/recovery-policy.mjs';
import { saveState } from '../src/lib/dedupe.mjs';
import {reprocessTriage,upgradeLegacyTriage} from './reprocess-triage.mjs';
import {loadOriginalTriage} from '../src/lib/simple-triage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, 'data', 'catalogo');
const apply = process.argv.includes('--apply');
const includeSent = process.argv.includes('--include-sent');
const reclassify = process.argv.includes('--reclassify');
const demote = process.argv.includes('--demote');
const force = process.argv.includes('--force');
const titleOnlyGoogle = process.argv.includes('--title-only-google');
const pendingTriage = process.argv.includes('--pending-triage');
// --retry-failed remains accepted for older callers; failed items now stay in
// a durable, bounded-backoff queue instead of expiring after three attempts.
const limit = Math.min(60, Math.max(1, Number(process.argv.find((arg) => arg.startsWith('--limit='))?.split('=')[1] || 20)));
const requestedId = process.argv.find((arg) => arg.startsWith('--id='))?.split('=')[1] || '';
const requestedIds = process.argv.find((arg) => arg.startsWith('--ids='))?.slice('--ids='.length)
  .split(',').map((id) => id.trim()).filter(Boolean) || [];
if (force && !requestedId && !requestedIds.length) throw new Error('--force exige --id ou --ids');
const records = await loadCatalog(path.join(directory, 'arquivo-coletas.ndjson'));
let alternateUrls = [];
try { alternateUrls = (await readFile(path.join(directory, 'urls-recuperacao.ndjson'), 'utf8'))
  .split(/\r?\n/).filter(Boolean).map(JSON.parse); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const alternateById = new Map(alternateUrls.filter((row) => row.documento_id && /^https:\/\//.test(row.url || ''))
  .map((row) => [row.documento_id, row.url]));
const storedTexts = await readArticleTexts(directory);
const textById = new Map(storedTexts.map((row) => [row.documento_id, row]));
const attemptedAt = new Date().toISOString();
const state=JSON.parse(await readFile(path.join(root,'state/news-state.json'),'utf8'));
restoreRecoveryFailures(records,state);
const reviews = (await readFile(path.join(directory, 'revisoes-eventos.ndjson'), 'utf8'))
  .split(/\r?\n/).filter(Boolean).map(JSON.parse);
const reviewed = new Set(reviews.map((row) => row.documento_id));
for (const id of (await loadOriginalTriage(directory)).keys()) reviewed.add(id);
const eligible = [...records.values()].filter((row) => !textById.has(row.id) &&
  (!pendingTriage || row.triagem_automatica?.status==='processando' || row.decisao_base==='processando') &&
  (!requestedId || row.id.startsWith(requestedId)) &&
  (!requestedIds.length || requestedIds.some((id) => row.id.startsWith(id))) &&
  (includeSent || !row.enviado_em) && row.fonte !== 'Querido Diário' &&
  recoveryDue(row, { force }) &&
  (pendingTriage || row.triagem_automatica?.status==='processando'||lacksArticleText({ title: row.titulo, summary: row.trecho })) &&
  (!titleOnlyGoogle || (row.tipo_evento === 'GERAL' &&
    /^https:\/\/news\.google\.com\//.test(row.url) && contentQuality(row.titulo, row.trecho) !== 'trecho_disponivel')) &&
  ((requestedId || requestedIds.length) ||
    pendingTriage || titleOnlyGoogle || isRecoveryLead(row)));
const progressFile=path.join(directory,'recuperacao-inteligente.json');
let progress={pages:{},pauses:{},leads:{}};
try{progress=JSON.parse(await readFile(progressFile,'utf8'));}
catch(error){if(error.code!=='ENOENT')throw error;}
const before=JSON.stringify(progress);
for(const [host,end] of Object.entries(state.readingPauses||{}))
  progress.pauses[host]=Math.max(progress.pauses[host]||0,end);
const gate=hostRecovery(progress.pauses);
const cdn='https://cdn-amm.diariomunicipal.org/';
const pause=url=>gate.until(url) || (url.startsWith('https://amm.diariomunicipal.org/publicacao/')&&gate.until(cdn));
const queue = planRecovery(eligible, {limit,alternateById,pendingTriage,interleave:pendingTriage,paused:pause});
const candidates = queue.selected
  .map((row) => ({ kind: 'news', title: row.titulo,
    url: alternateById.get(row.id) || row.article_resolved_url || row.article_url || row.url, source: row.fonte,
    summary: row.trecho, publishedAt: row.data_publicacao, catalogId: row.id }));

const failureReasons = new Map();
const resolvedUrls = new Map();
const attemptedIds = new Map();
const httpAudit = createHttpAudit(Date.now,gate);
const copies=new Map();
for(const item of candidates){
  const row=records.get(item.catalogId);
  if(row.decisao_base!=='processando'||row.enviado_em)continue;
  const {copy,leads}=archiveOptions(row,records,textById);
  if(leads.length)progress.leads[row.id]=leads;
  if(copy&&!reviewed.has(row.id)&&copy.url_artigo===item.url)copies.set(row.id,copy);
}
const started=Date.now(),checkAccess=cdnPermission();
const skip=item=>{
  if(copies.has(item.catalogId))return true;
  if(!pause(item.url))return false;
  queue.deferred.set(item.catalogId,'leitura adiada por recuo do servidor');
  return true;
};
const result = await enrichArticles(candidates, { fetchImpl: httpAudit.observe('recuperação'), limit, concurrency: 1, maxDurationMs: 90000,
  shouldDefer:skip,
  renderPublic:pendingTriage&&apply&&process.env.GITHUB_ACTIONS==='true'&&process.env.GITHUB_EVENT_NAME==='schedule'?
    browserReader():undefined,
  readBatch:(html,item,fetchImpl)=>records.get(item.catalogId)?.decisao_base==='processando'?
    readAmmBatch(html,item,{cache:progress.pages,fetchImpl,checkAccess,deadline:Math.min(started+88000,Date.now()+16000)}):null,
  // Selection already checks relevance or previous recovery attempts above.
  includeUnsignaled: true, requireOriginal: pendingTriage, preserveOrder: pendingTriage,
  onAttempt: (item) => attemptedIds.set(item.catalogId,new Date().toISOString()),
  onResolved: (item, url) => resolvedUrls.set(item.catalogId, url),
  onFailure: (item, reason) => failureReasons.set(item.catalogId, reason) });
for(const item of result.items){
  const copy=copies.get(item.catalogId);
  if(copy)Object.assign(item,{articleUrl:copy.url_artigo,articleReader:copy.leitor,rawText:copy.texto,
    summary:copy.texto.slice(0,1800),contentProvenance:'pagina_original'});
}
if (apply && process.env.RADAR_READ_METRICS === 'true') {
  const out = path.join(root,'output');
  try {
    await mkdir(out,{recursive:true});
    await appendFile(path.join(out,'http-recovery.ndjson'),JSON.stringify(httpAudit.report())+'\n');
  } catch { console.warn('[diagnóstico] Não foi possível gravar as métricas HTTP de recuperação.'); }
}
if(pendingTriage && apply){
  for(const row of eligible){
    const reason=copies.has(row.id)?'íntegra conferida no acervo':
      attemptedIds.has(row.id)?'tentativa realizada':queue.deferred.get(row.id) || 'limite de tempo da rodada';
    row.article_queue_observation={at:attemptedAt,reason,runId:process.env.GITHUB_RUN_ID || ''};
  }
}
let changed = 0; let newCandidates = 0;
for (const item of result.items) {
  if (!attemptedIds.has(item.catalogId)&&!copies.has(item.catalogId)) continue;
  const row = records.get(item.catalogId);
  const reason=failureReasons.get(row.id)||'';
  if(reason==='paginas_em_andamento'||reason==='recuo_servidor'){
    const partial=progress.pages[row.id];
    row.article_queue_observation={at:attemptedAt,reason:partial?
      'páginas verificadas: '+partial.pages.length+'/'+partial.total:'leitura adiada por recuo do servidor'};
    console.log('[recuperação]',row.id.slice(0,8),row.article_queue_observation.reason);
    continue;
  }
  if(!copies.has(row.id))records.set(row.id, recoveryAttempt(row, { now: attemptedIds.get(item.catalogId),
    reason, waitUntil:pause(resolvedUrls.get(row.id)||item.url)||0, resolvedUrl: resolvedUrls.get(row.id) }));
  else records.set(row.id,attachRecoveredText(row,copies.get(row.id)));
  if(apply&&process.env.PERSIST_STATE==='true'&&checkpointRecoveryFailure(state,records.get(row.id),{runId:process.env.GITHUB_RUN_ID||''}))
    await saveState(path.join(root,'state/news-state.json'),state);
  console.log(`[retroativo:acesso] ${row.id.slice(0, 8)} ${failureReasons.get(row.id) || 'texto recuperado'}`);
  if (item.contentProvenance !== 'pagina_original') continue;
  const fullText = redactPublicText(item.rawText || item.summary || '');
  const textHash = createHash('sha256').update(fullText).digest('hex');
  textById.set(row.id, { documento_id: row.id, url_original: row.url,
    url_artigo: item.articleUrl, recuperado_em: new Date().toISOString(),
    leitor: item.articleReader || '', texto_sha256: textHash, texto: fullText });
  if (reviewed.has(row.id) || row.enviado_em) {
    records.set(row.id, attachRecoveredText(records.get(row.id), textById.get(row.id)));
    changed += 1;
    console.log(`[retroativo:revisado] ${row.id.slice(0, 8)} ${fullText.length} caracteres; decisão, prova revisada e envio preservados`);
    continue;
  }
  const { classification, candidate: suggested, fields: suggestionFields } = recoveredSuggestion(row,
    textById.get(row.id), { reviewed: reviewed.has(row.id) });
  if (!apply) console.log(`[retroativo:prévia] ${row.id.slice(0, 8)} ${item.articleReader || 'leitor não identificado'} | ${classification.category} | ${(classification.evidenceText || item.summary || '').slice(0, 180)}`);
  if (suggested) {
    newCandidates += 1;
    console.log(`[retroativo:revisar] ${row.titulo.slice(0, 115)} → sugestão ${classification.category} (${classification.score}); classificação original mantida`);
  }
  const excerpt = classification.category === 'GERAL' && !classification.stage
    ? item.summary : classification.evidenceText || item.summary;
  const agreedCategory = item.extractionCategories?.readability &&
    item.extractionCategories.readability === item.extractionCategories.trafilatura &&
    item.extractionCategories.readability === classification.category;
  const categoryChanged = reclassify && row.tipo_evento !== 'GERAL' &&
    classification.category !== row.tipo_evento && agreedCategory && !item.extractionDisagreement &&
    (classification.category === 'GERAL' ? demote && item.rawText?.length >= 500 : classification.score >= 5);
  if (categoryChanged) console.log(`[retroativo:categoria] ${row.id.slice(0, 8)} ${row.tipo_evento} → ${classification.category}; conferência documental ainda necessária`);
  records.set(row.id, { ...records.get(row.id), article_url: item.articleUrl,
    trecho: excerpt.slice(0, 500), etapa: classification.stage || row.etapa,
    article_text_sha256: textHash, article_reader: item.articleReader || '',
    article_recovery_reason: '',
    ...suggestionFields,
    tipo_evento: categoryChanged ? classification.category : row.tipo_evento,
    situacao_analise: categoryChanged
      ? classification.category === 'GERAL'
        ? `descartado após leitura integral — ${row.tipo_evento} sem evento institucional comprovado`
        : `categoria recalculada após leitura integral — ${row.tipo_evento} → ${classification.category}; conferir`
      : row.situacao_analise });
  changed += 1;
}
console.log(`[retroativo] ${candidates.length} selecionado(s), ${result.attempted} tentativa(s), ${changed} texto(s) recuperado(s), ${newCandidates} sugestão(ões) para revisão${includeSent ? '; envios antigos incluídos, sem reenviar' : ''}.`);
for(const bucket of [progress.pages,progress.leads])for(const id of Object.keys(bucket)){
  const row=records.get(id);
  if(!row||textById.has(id)||row.decisao_base!=='processando')delete bucket[id];
}
if(apply&&JSON.stringify(progress)!==before){
  const tmp=progressFile+'.'+process.pid+'.tmp';
  await writeFile(tmp,JSON.stringify(progress)+'\n');
  await rename(tmp,progressFile);
}
if (apply && candidates.length) {
  await writeArticleTexts(directory, [...textById.values()]
    .sort((a, b) => a.documento_id.localeCompare(b.documento_id)));
  // Save the recovered body and its decision together, rather than leaving only
  // a suggestion until another workflow happens to rediscover this publication.
  await saveCatalog(directory, records);
  await reprocessTriage(directory,{state,apply:true});
  await upgradeLegacyTriage(directory,records,state,reviewed);
  const counts = await saveCatalog(directory, records);
  console.log(`[retroativo] Catálogo atualizado: ${counts.all} documentos. Nenhum envio ao WhatsApp foi realizado.`);
} else if (!apply) console.log('[retroativo] Prévia apenas. Use --apply para salvar os textos recuperados.');

import { historicalRegistration, historicalNotice } from './registry-audit.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { buildDashboardData, readDashboardInputs } from '../../scripts/build-dashboard.mjs';
import { publicationBucket } from '../../dashboard/src/triage-model.mjs';
import { catalogRecord, loadCatalog, previewCatalog } from './catalog.mjs';
import { canonicalUrl, itemId, selectUnseen } from './dedupe.mjs';
import { verifiedTriage } from './triage-proof.mjs';
import { decidePublication, isNotifiable } from './publication-gate.mjs';
import { isWhatsAppCategoryAllowed } from './whatsapp-policy.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const documentId = item => item.weeklyEvidence?.documentId || digest(canonicalUrl(item.url || ''));

// A fila pode receber um documento antes da gravação do catálogo. Projetar
// esses documentos com as mesmas tabelas, vínculos e revisões usadas no Pages.
// Nunca promover um registro já arquivado a partir de uma cópia da fila.
export async function loadPublicationIndex(directory, state, { incoming = [], now = new Date(), lookbackHours } = {}) {
  const records = await loadCatalog(path.join(directory, 'arquivo-coletas.ndjson'));
  const originalSize = records.size;
  for (const item of incoming) {
    const row = catalogRecord(item, now.toISOString(), now.toISOString());
    if (row && !records.has(row.id)) records.set(row.id, row);
  }
  const tables = records.size === originalSize ? undefined :
    await previewCatalog(directory, records, { now, lookbackHours });
  const inputs = await readDashboardInputs(directory, [...records.values()], tables);
  // Os descartados fora da tabela de eventos não podem entrar em nenhum canal.
  const ids = new Set(inputs.events.map(row => row.id));
  const data = buildDashboardData({ ...inputs, archive: inputs.archive.filter(row => ids.has(row.id)),
    decisions: state.decisions || {} }, now.toISOString());
  const texts = new Map(inputs.articleTexts.map(text => [text.documento_id, text]));
  const index = new Map();
  for (const record of data.items) {
    const row = records.get(record.id);
    const text = texts.get(record.id);
    const proof = record.automaticOriginalReview;
    const verified = Boolean(text && proof?.status === 'confirmado' && proof.category === record.category &&
      text.texto_sha256 === proof.bodyHash && (!row?.article_text_sha256 || row.article_text_sha256 === proof.bodyHash) &&
      verifiedTriage(proof, text.texto) && proof.sourceUrl &&
      [text.url_artigo, text.url_original].some(url => url && canonicalUrl(url) === canonicalUrl(proof.sourceUrl)));
    index.set(record.id, { record, verified, url: row?.url || record.url, articleUrl: row?.article_url });
  }
  return index;
}

export function publicationBlock(index, item, channel) {
  const entry = index.get(documentId(item));
  if (!entry) return 'Sem decisão no catálogo.';
  const { record, verified, url, articleUrl } = entry;
  if (historicalRegistration(record) || historicalRegistration(item)) return historicalNotice;
  if (![url, articleUrl].some(value => value && canonicalUrl(value) === canonicalUrl(item.url || '')))
    return 'URL divergente do documento.';
  if (publicationBucket(record) !== 'accepted') return 'Fato ou cadastro sem validação.';
  if (item.previewOnly || record.previewOnly || !isWhatsAppCategoryAllowed(item) ||
      record.category !== item.classification?.category) return 'Categoria ou fonte sem autorização.';
  if (['rejeitado','data_inconsistente','data_nao_verificada','revisao','descartado','previa'].includes(record.alertDecision) ||
      ['rejected','disputed'].includes(record.aiStatus) || ['rejected','disputed'].includes(item.aiReview?.status))
    return record.alertReason || 'Revisão ou data impede publicação.';
  if (channel === 'weekly') {
    if (item.weeklyDecision !== 'incluir' || !item.weeklyEvidence?.documentId) return 'Sem autorização semanal.';
    // A revisão humana já foi conferida contra o trecho selado em prepareWeeklyState.
    if (record.editorialReview) return record.editorialReview.evidence &&
      record.editorialReview.evidence === item.weeklyEvidence.evidence ? '' : 'Prova editorial divergente.';
  } else if (channel !== 'alert' || record.sentAt || record.alertDecision !== 'elegivel' ||
      item.publicationDecision !== 'elegivel') return 'Alerta já enviado ou sem autorização.';
  const proof = record.automaticOriginalReview;
  if (!verified || !proof || proof.retroactive || item.triage?.retroactive ||
      proof.bodyHash !== item.triage?.bodyHash || item.triage?.status !== 'confirmado' ||
      item.triage.category !== record.category || item.triage.sourceUrl !== proof.sourceUrl ||
      item.triage.evidence !== proof.evidence) return 'Prova ausente, histórica ou divergente.';
  const flag = channel === 'weekly' ? 'weeklyAllowed' : 'alertAllowed';
  if (proof[flag] === false || item.triage[flag] === false) return 'Canal bloqueado na decisão.';
  return '';
}

export function canAlert(index, item, state, options = {}) {
  if (publicationBlock(index, item, 'alert') || !verifiedTriage(item.triage, item.rawText)) return false;
  const ready = decidePublication(item, options);
  if (ready.publicationDecision !== 'elegivel' || !isNotifiable(ready, options.minimumScore)) return false;
  const id = itemId(item);
  if (item.id && item.id !== id) return false;
  const urls = new Set([item.url,item.articleUrl].filter(Boolean).map(canonicalUrl));
  if (Object.values(state.seen || {}).some(receipt => [receipt.url,receipt.articleUrl]
    .some(url => url && urls.has(canonicalUrl(url))))) return false;
  return selectUnseen([{ ...item }], { ...state, seen: state.seen || {}, pending: {} }, options).length === 1;
}

export function screenWeeklyState(prepared, index) {
  const blocked = new Map();
  const observations = {};
  for (const [key, observation] of Object.entries(prepared.observations)) {
    const item = observation.item;
    const reason = publicationBlock(index, item, 'weekly');
    if (reason && item.weeklyDecision === 'incluir') blocked.set(documentId(item), reason);
    observations[key] = reason ? { ...observation, item: { ...item, weeklyDecision: 'excluir' } } : observation;
  }
  const weeklySelectionAudit = prepared.weeklySelectionAudit.map(entry => entry.included && blocked.has(entry.id)
    ? { ...entry, included: false, reason: blocked.get(entry.id) } : entry);
  return { ...prepared, observations, weeklySelectionAudit };
}

export function eligibleHighlights(items, current, index) {
  const active = new Map(current.map(item => [documentId(item), item]));
  return items.filter(item => {
    const source = active.get(documentId(item));
    return source && source.weeklyDate === item.weeklyDate && !publicationBlock(index, item, 'weekly');
  });
}

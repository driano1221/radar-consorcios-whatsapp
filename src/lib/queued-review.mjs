import { rateioReview, verifiedRateio } from './reviewed-rateios.mjs';
import { canonicalUrl, itemId, selectUnseen } from './dedupe.mjs';
import { verifiedTriage } from './triage-proof.mjs';
import { decidePublication, isNotifiable } from './publication-gate.mjs';

const approved = new WeakSet();
export const isReviewedPending = item => approved.has(item);

export function pendingReviewFor(item) {
  return rateioReview(canonicalUrl(item.url), item.id) || rateioReview(canonicalUrl(item.articleUrl));
}

// Não cadastrar aprovação de IA. Esta autorização vale só para a entrada
// original, antes de qualquer tentativa, e não renova a janela da fonte.
export function reviewedPending(item, state, { confirmedEvents, editorialGuard, scheduled, now = new Date(), ...options } = {}) {
  const review = pendingReviewFor(item);
  if (!review?.approval) return item;
  const { queueId, queuedAt, expiresAt } = review.approval;
  const pending = state.pending?.[queueId];
  const triage = item.triage;
  const verified = verifiedRateio(item.url, item.rawText);
  if (!scheduled || !confirmedEvents || !editorialGuard || editorialGuard.has(review.url) || !state.seen ||
      !verified || !pending?.item || pending.queuedAt !== queuedAt || pending.attempts !== 0 ||
      pending.lastAttemptAt || item.id !== queueId || itemId(item) !== queueId ||
      pending.item.rawText !== item.rawText || item.articleUrl !== review.url ||
      item.publishedAt !== review.publishedAt || !(now.getTime() < Date.parse(expiresAt)) ||
      item.kind !== 'gazette' || item.previewOnly || item.editorialDecision || state.aiReviews?.[queueId] ||
      item.classification?.category !== 'RATEIO' || item.classification.proofKind !== 'documented_rateio' ||
      triage?.sourceUrl !== review.url || triage.category !== 'RATEIO' || triage.status !== 'confirmado' || triage.retroactive ||
      triage.alertAllowed === false || !verifiedTriage(triage, item.rawText)) return null;
  const ready = decidePublication(item, { ...options, now });
  if (ready.publicationDecision !== 'elegivel' || !isNotifiable(ready, options.minimumScore)) return null;
  const receipts = Object.values(state.seen);
  if (receipts.some(r => [r.url, r.articleUrl].some(url => canonicalUrl(url) === review.url))) return null;
  const otherPending = { ...state.pending };
  delete otherPending[queueId];
  const [unique] = selectUnseen([ready], { ...state, pending: otherPending }, { confirmedEvents });
  if (!unique) return null;
  const result = { ...unique, approvedDocument: true,
    presentationTitle: `${verified.acronym} · ${verified.city} (${verified.uf})`,
    verifiedRateioSummary: `O extrato reúne ${verified.contracts} contratos de rateio para serviços públicos de saúde.` };
  approved.add(result);
  return result;
}

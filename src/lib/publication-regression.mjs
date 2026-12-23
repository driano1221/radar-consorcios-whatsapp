import { createHash } from 'node:crypto';
import { publicationBucket } from '../../dashboard/src/triage-model.mjs';

// Não incluir nomes inferidos, aliases do índice, horários de processamento,
// fila ou recibos. Uma nova grafia isolada não é uma nova prova.
export function evidenceFingerprint(item) {
  const review = item.editorialReview;
  return createHash('sha256').update(JSON.stringify([
    item.automaticOriginalReview?.bodyHash || item.automaticAlternativeReview?.bodyHash,
    item.evidence, review?.decision, review?.evidence, review?.evidenceUrl, review?.facts,
  ])).digest('hex');
}

export function compareConfirmations(items, baseline) {
  const current = new Map(items.map(item => [item.id, item]));
  const changes = [];
  for (const [id, before] of Object.entries(baseline)) {
    const item = current.get(id);
    if (item && publicationBucket(item) === 'accepted') continue;
    const after = item ? evidenceFingerprint(item) : null;
    const review = item?.editorialReview;
    const explanation = review?.evidence && review.reason && ['nao_evento','duplicata'].includes(review.decision)
      ? review.reason : '';
    changes.push({ id, before, after, status: item ? publicationBucket(item) : 'missing',
      reason: item?.metadata?.warnings?.join(' ') || item?.reason || 'Documento ausente',
      // Só uma revisão documentada pode justificar automaticamente a mudança.
      justified: Boolean(after && before !== after && explanation), explanation });
  }
  return changes;
}

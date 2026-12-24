import {createHash} from 'node:crypto';
import {canonicalUrl} from './dedupe.mjs';
import {publicationBucket} from '../../dashboard/src/triage-model.mjs';
import cohort from '../../config/registry-review-20261223.json' with {type:'json'};

const digest=value=>createHash('sha256').update(value).digest('hex');
const aliases=new Set(cohort.aliases);
export const historicalNotice='Revisão cadastral de acervo. Sem alerta ou inclusão retroativa no resumo.';

export function historicalRegistration(item) {
  return Object.hasOwn(cohort.pending,item.id) || Object.hasOwn(cohort.pending,item.weeklyEvidence?.documentId) ||
    !item.documentParentId && [item.url,item.articleUrl].some(url=>url && aliases.has(digest(canonicalUrl(url))));
}

// Controlar os campos aceitos, independentemente de recência, fila, recibos
// ou novas citações. Uma revisão editorial fundamentada tem precedência.
export function registryFingerprint(item) {
  const m=item.metadata;
  if(publicationBucket(item)!=='accepted') return '';
  return digest(JSON.stringify([item.category,item.stage,m.consortium.value,m.uf.value,
    m.municipality.value,m.municipality.status==='não aplicável',m.identity?.cnpj || '']));
}

export function auditRegistry(index) {
  const issues=[];
  for(const [id,expected] of Object.entries({...cohort.confirmed,...cohort.pending})) {
    const item=index.get(id)?.record;
    if(!item) { issues.push({id,reason:'registro ausente'}); continue; }
    if(Object.hasOwn(cohort.pending,id) && (!historicalRegistration(item) || item.deliveryQueued && !item.sentAt))
      issues.push({id,reason:'revisão histórica na fila'});
    if(!expected || registryFingerprint(item)===expected) continue;
    const review=item.editorialReview;
    if(review?.reason && review.evidence && ['duplicata','nao_evento'].includes(review.decision)) continue;
    issues.push({id,reason:'conferir mudança no cadastro ou na classificação'});
  }
  return issues;
}

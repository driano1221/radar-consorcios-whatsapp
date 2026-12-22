import test from 'node:test';
import assert from 'node:assert/strict';
import { readArticleTexts } from '../src/lib/article-text-files.mjs';
import { reviewedPending, isReviewedPending } from '../src/lib/queued-review.mjs';
import { rateioReview } from '../src/lib/reviewed-rateios.mjs';
import { classifyItem } from '../src/lib/classifier.mjs';
import { decidePublication } from '../src/lib/publication-gate.mjs';
import { applySimpleTriage } from '../src/lib/simple-triage.mjs';
import { enqueuePending, listPending, markSeen, alertMessageId } from '../src/lib/dedupe.mjs';
import { reviewQueue } from '../src/lib/ai-review.mjs';
import { sendMessages } from '../src/lib/whatsapp.mjs';
import { formatWhatsAppMessage } from '../src/lib/format.mjs';
import { selectApprovedPending } from '../scripts/send-approved-pending.mjs';
import { applyActParties } from '../src/lib/act-parties.mjs';

// Documento do acervo permanente, sem depender da fila ou de recibos que expiram.
const url = 'https://www.diariomunicipal.com.br/amp/materia/D856928B';
const { approval, publishedAt } = rateioReview(url);
const stored = (await readArticleTexts('data/catalogo')).find(row => row.url_artigo === url);
const options = { scheduled: true, confirmedEvents: new Map(), editorialGuard: new Map(),
  now: new Date('2026-12-22T17:45:00Z') };

function fixture() {
  const raw = { url, articleUrl: url, publishedAt, kind: 'gazette', rawText: stored.texto,
    title: 'EXTRATOS DE CONTRATOS DE RATEIO', territoryName: 'Guaira', source: 'Diário Municipal AMP-PR' };
  const item = applySimpleTriage(decidePublication({ ...raw, classification: classifyItem(raw) }, options));
  const state = { seen: {} };
  enqueuePending(state, [item], approval.queuedAt);
  return { state, item: listPending(state)[0], pending: state.pending[approval.queueId] };
}

test('rateio documental identifica as partes do extrato e preserva o cadastro em conflito', () => {
  const fresh = () => ({ url, categoryFamily: 'RATEIO', baseDecision: 'confirmado', municipality: 'Guaira',
    metadata: { names: [], warnings: [], accepted: false, uf: { value: 'PR' } } });
  const act = fresh();
  applyActParties(act, stored);
  assert.equal(act.metadata.accepted, true);
  assert.equal(act.metadata.parties.cnpj, '17420047000107');
  assert.equal(act.municipality, 'Palotina e Marechal Cândido Rondon');
  assert.equal(act.metadata.parties.contracts, 3);
  for (const other of [{ ...fresh(), editorialReview: { facts: { municipios: ['Outra'] } } },
      { ...fresh(), documentParentId: 'outro' }, { ...fresh(), baseDecision: 'descartado' }]) {
    applyActParties(other, stored);
    assert.equal(other.metadata.accepted, false);
  }
});

test('um alerta documental respeita cotas, dispensa IA e conserva recibo e identificador originais', async () => {
  const { state, item } = fixture();
  const ready = reviewedPending(item, state, options);
  assert.ok(isReviewedPending(ready));
  const queue = maxPosts => reviewQueue([ready], state, { maxPosts, maxCallsRun: 0, now: options.now, isReviewedPending });
  assert.equal((await queue(0)).selected.length, 0);
  const { selected, callsRun } = await queue(1);
  assert.equal(callsRun, 0);
  assert.equal(selected.length, 1);
  assert.deepEqual(state.aiReviews, {});
  const chosen = applySimpleTriage(selected[0]);
  assert.equal(chosen.catalogDecision, 'confirmado');
  assert.equal(alertMessageId(chosen), alertMessageId(item));
  const text = formatWhatsAppMessage(chosen);
  assert.match(text, /CONSAMU · Palotina e Marechal Cândido Rondon \(PR\)/);
  assert.match(text, /3 contratos de rateio/);
  assert.doesNotMatch(text, /Guaira|pagos/i);
  assert.ok(reviewedPending(chosen, state, options));
  markSeen(state, chosen, options.now.toISOString());
  assert.equal(listPending(state).length, 0);
  assert.ok(state.seen[approval.queueId]?.sentAt);
  assert.equal(reviewedPending(item, state, options), null);
  assert.equal(enqueuePending(state, [item]), 0);
});

test('a autorização não se transfere para outra fila, conteúdo, decisão, execução ou prazo', async () => {
  const { item, state, pending } = fixture();
  for (const change of [{ scheduled: false }, { lookbackHours: 24 }, { minimumScore: 1000 },
      { now: new Date(approval.expiresAt) }, { editorialGuard: new Map([[url, {}]]) }]) {
    assert.equal(reviewedPending(item, state, { ...options, ...change }), null);
  }
  for (const change of [{ rawText: item.rawText + '!' }, { previewOnly: true }, { title: 'Outro' },
      { triage: { ...item.triage, alertAllowed: false } }, { triage: { ...item.triage, retroactive: true } }]) {
    assert.equal(reviewedPending({ ...item, ...change }, state, options), null);
  }
  for (const change of [{ attempts: 1 }, { queuedAt: options.now.toISOString() }]) {
    const pendingState = { ...state, pending: { [item.id]: { ...pending, ...change } } };
    assert.equal(reviewedPending(item, pendingState, options), null);
  }
  for (const receipt of [{ url }, { articleUrl: url }, { url: url + '?utm_source=test' }]) {
    assert.equal(reviewedPending(item, { ...state, seen: { alias: receipt } }, options), null);
  }
  assert.deepEqual(selectApprovedPending(state, [item.id], { guard: new Map() }), []);
  const duplicate = { ...state, pending: { ...state.pending, alias: pending } };
  assert.equal(reviewedPending(item, duplicate, options), null);
  const copy = { ...item, approvedDocument: true };
  assert.equal(isReviewedPending(copy), false);
  assert.equal((await reviewQueue([copy], state, { maxCallsRun: 0, isReviewedPending })).selected.length, 0);
});

test('expiração durante a conexão não produz envio nem recibo', async () => {
  const { item, state } = fixture();
  const ready = reviewedPending(item, state, options);
  let attempts = 0;
  const sent = await sendMessages({ groupId: '1@g.us', messages: [{ item: ready }],
    connectImpl: async () => ({ sendMessage: () => attempts++, end() {} }),
    beforeSend: message => Boolean(reviewedPending(message.item, state, { ...options, now: new Date(approval.expiresAt) })),
    onSent: () => attempts++ });
  assert.equal(attempts, 0);
  assert.deepEqual(sent, []);
});
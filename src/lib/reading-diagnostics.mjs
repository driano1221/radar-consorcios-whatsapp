import { createHash } from 'node:crypto';

const hour = 3600000;
const sha = text => createHash('sha256').update(text).digest('hex');
const ms = t => Date.parse(t || '');
const idPattern = /^[a-f0-9]{64}$/;

// Metrics never grant admission, reclassify a document or touch delivery state.
export function verifiedReading(row, body, now) {
  if (!body || body.documento_id !== row.id || !body.texto?.trim() || !body.leitor ||
      !body.url_artigo || !body.url_original || ![row.url,row.article_url,row.article_resolved_url].includes(body.url_original) ||
      ![row.url,row.article_url,row.article_resolved_url].includes(body.url_artigo) ||
      !Number.isFinite(ms(body.recuperado_em)) || ms(body.recuperado_em)>now ||
      sha(body.texto)!==body.texto_sha256 ||
      (row.article_text_sha256 && row.article_text_sha256!==body.texto_sha256)) return null;
  return { at: body.recuperado_em, sha256: body.texto_sha256, reader: body.leitor };
}

export function normalizedFailure(message='') {
  const code = message.match(/\bhttp[ _](\d{3})\b/i);
  if (code) return 'http_'+code[1];
  if (/páginas verificadas/i.test(message)) return 'leitura_parcial';
  if (/timeout|timed out|sem_resposta|aborted/i.test(message)) return 'sem_resposta';
  if (/adiada|limite por fonte|limite de tempo|limite da rodada/i.test(message)) return 'adiado';
  if (/excede|limite_paginas|grande_demais|limite_pdf/i.test(message)) return 'limite_documento';
  if (/bot|captcha/i.test(message)) return 'antibot';
  return message ? 'outra_falha' : '';
}

export function measureReadings(records, now, hours) {
  const cutoff = hours*hour;
  const due = records.filter(r=>now-ms(r.firstSeenAt)>=cutoff);
  const recovered = due.filter(r=>r.reading && ms(r.reading.at)-ms(r.firstSeenAt)<=cutoff).length;
  return { hours, due: due.length, recovered, outside: due.length-recovered,
    tooEarly: records.length-due.length, percent: due.length ? Math.round(1000*recovered/due.length)/10 : null };
}

// The one-off follow-up uses a common start, independent of each document's age.
// A delayed job can prove an earlier reading by timestamp, but cannot backdate
// the current editorial decision. Keep each published balance immutable.
export function followReadings(previous, report) {
  const watch = previous.followUp;
  if (!watch) return;
  const balances = [...watch.balances];
  const byId = new Map(report.records.map(r=>[r.id,r]));
  for (const hours of [24,48]) {
    const cutoff = ms(watch.startedAt)+hours*hour;
    if (ms(report.at)<cutoff || balances.some(b=>b.hours===hours)) continue;
    const items = watch.documents.map(({id,name})=>{
      const r = byId.get(id);
      const reliable = r && !r.integrityWarning;
      const readByCutoff = reliable ? !!r.reading && ms(r.reading.at)<=cutoff : null;
      return {id,name,readByCutoff,readingAt:r?.reading?.at ?? null,
        observedStatus:reliable ? r.status : 'verificar_integridade',
        observedDecision:r?.decision ?? null, observedReason:r?.reason ?? null,
        observedAttempts:r?.recoveryAttempts ?? null};
    });
    balances.push({hours,cutoff:new Date(cutoff).toISOString(),observedAt:report.at,runId:report.runId,
      recovered:items.filter(i=>i.readByCutoff).length,
      uncertain:items.filter(i=>i.readByCutoff===null).length,items});
  }
  return {...watch,balances};
}

// Start at discovery, not the most recent retry. Keep unresolved entries across
// skipped runs and missing archive rows. Closing by barrier is never recovery.
export function updateReadings({previous=[], observations, now, runId}) {
  const at = new Date(now).toISOString();
  const entries = new Map(previous.map(p=>[p.id,p]));
  const prior = new Map(entries);
  for (const { row, decision, method, body, portalError } of observations) {
    if (!idPattern.test(row.id)) throw new Error('ID de diagnóstico inválido');
    const old = entries.get(row.id);
    const firstSeenAt = old?.firstSeenAt || row.primeira_coleta;
    const reading = verifiedReading(row,body,now);
    if (!old && (reading || decision!=='processando' && !portalError)) continue;
    if (!Number.isFinite(ms(firstSeenAt)) || ms(firstSeenAt)>now) continue;
    if (old?.reading && (!reading || old.reading.sha256!==reading.sha256)) {
      entries.set(row.id,{...old,integrityWarning:true});
      continue;
    }
    const barrier = method==='barreira_de_leitura';
    const attempts = Number(row.article_attempts || 0);
    const reason = normalizedFailure((row.article_queue_observation?.reason?.startsWith('páginas verificadas') && row.article_queue_observation.reason) || portalError || row.article_recovery_reason ||
      (row.article_queue_observation?.reason!=='tentativa realizada' && row.article_queue_observation?.reason || ''));
    const status = reading ? 'recuperado' : barrier ? 'barreira' :
      decision==='processando' || portalError ? 'aguardando' : 'encerrado_sem_integra';
    const closedAt = status==='aguardando' ? null : old?.status===status ? old.closedAt : at;
    const firstReason = old?.firstReason || reason;
    entries.set(row.id,{id:row.id, firstSeenAt, firstReason, status, decision, closedAt,
      reason:reading ? '' : reason || old?.reason || '', recoveryAttempts:attempts,
      attemptedAt:row.article_attempted_at || null,
      nextAttemptAt:status==='aguardando' ? row.article_next_attempt_at || null : null,
      reading, ...(reading ? { elapsedMinutes: Math.max(0,Math.ceil((ms(reading.at)-ms(firstSeenAt))/60000)) } : {})});
  }
  const records = [...entries.values()].filter(r=>!r.closedAt || now-ms(r.closedAt)<=30*24*hour)
    .sort((a,b)=>a.id.localeCompare(b.id));
  const waiting = records.filter(r=>r.status==='aguardando');
  const resumed = records.filter(r=>r.reading && prior.get(r.id)?.status==='aguardando');
  return {version:1, at, runId, records, summary:{
    newPending:records.filter(r=>!prior.has(r.id) && r.status==='aguardando').length,
    priorWaiting:previous.filter(r=>r.status==='aguardando').length,
    recoveredSinceLast:resumed.length,
    after429:resumed.filter(r=>prior.get(r.id).reason==='http_429').length,
    integrityWarnings:records.filter(r=>r.integrityWarning).length,
    waiting:waiting.length, older24:waiting.filter(r=>now-ms(r.firstSeenAt)>=24*hour).length,
    older48:waiting.filter(r=>now-ms(r.firstSeenAt)>=48*hour).length,
    barriers:records.filter(r=>r.status==='barreira').length,
    recovered:records.filter(r=>r.reading).length,
    windows:[24,48].map(h=>measureReadings(records,now,h))}};
}

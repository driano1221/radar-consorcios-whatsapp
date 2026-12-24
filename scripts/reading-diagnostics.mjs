import { readFile, mkdir, writeFile, rename, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { buildDashboardData, readDashboardInputs } from './build-dashboard.mjs';
import { updateReadings, followReadings } from '../src/lib/reading-diagnostics.mjs';

const output = path.resolve(process.env.OUTPUT_DIR || 'output');
const file = 'data/diagnosticos/leituras.json';
async function optional(name, fallback) {
  try { return await readFile(name,'utf8'); }
  catch (e) { if (e.code==='ENOENT') return fallback; throw e; }
}
const previous = JSON.parse(await optional(file,'{"version":1,"records":[]}'));
if (previous.version!==1 || !Array.isArray(previous.records)) throw Error('Histórico de leitura inválido');
const tracked = new Set(previous.records.map(r=>r.id));
const problems = new Map();
if (process.argv.includes('--collection')) {
  const plan = JSON.parse(await optional(path.join(output,'gazette-cursors.json'),'{}'));
  for (const site of Object.values(plan)) for (const row of site.pending || []) {
    if (row.extractionError) problems.set(row.url,row.extractionError);
  }
}
const input = await readDashboardInputs('data/catalogo');
const archive = input.archive.filter(row=>tracked.has(row.id) || problems.has(row.url) ||
  row.decisao_base==='processando' || row.triagem_automatica?.status==='processando');
const items = new Map(buildDashboardData({...input,archive}).items.map(i=>[i.id,i]));
const texts = new Map(input.articleTexts.map(t=>[t.documento_id,t]));
const observations = archive.flatMap(row=>{
  const item = items.get(row.id);
  return item ? [{row, decision:item.baseDecision,
    method:item.automaticOriginalReview?.method || row.triagem_automatica?.method,
    body:texts.get(row.id), portalError:problems.get(row.url)}] : [];
});
const report = updateReadings({previous:previous.records,observations,now:Date.now(),
  runId:process.env.GITHUB_RUN_ID || 'referencia'});
report.followUp = followReadings(previous,report);
const {summary:s} = report;
const lines = ['### Diagnóstico de leitura',
  'Contagem HTTP por servidor e etapa, incluindo repetições. Uma resposta 2xx por si só não comprova leitura.',
  'Tempo desde a primeira coleta dos documentos acompanhados. Encerramentos mantidos por 30 dias.',
  'Da fila anterior: '+s.recoveredSinceLast+'/'+s.priorWaiting+' com leitura recuperada, incluindo '+s.after429+' após 429. Novas pendências: '+s.newPending+'. Alertas de integridade: '+s.integrityWarnings+'.',
  'Aguardando leitura: '+s.waiting+' · há 24 h ou mais: '+s.older24+' · há 48 h ou mais: '+s.older48,
  'Íntegras verificadas: '+s.recovered+' · barreiras técnicas: '+s.barriers];
for (const w of s.windows) lines.push('- Em '+w.hours+' h: '+(w.due ? w.recovered+'/'+w.due+' ('+w.percent+'%)' : 'sem janela completa')+' · ainda em observação: '+w.tooEarly);
const progress=JSON.parse(await optional('data/catalogo/recuperacao-inteligente.json','{}'));
for(const [id,b] of Object.entries(progress.pages||{}))
  lines.push('- Anexo '+id.slice(0,8)+' · '+b.pages.length+'/'+b.total+' páginas guardadas. Leitura parcial, sem decisão.');
for(const [id,leads] of Object.entries(progress.leads||{}))
  lines.push('- Documento '+id.slice(0,8)+' · possíveis fontes no acervo, sem equivalência automática: '+leads.map(x=>x.slice(0,8)).join(', '));
const collection = JSON.parse(await optional(path.join(output,'http-collection.json'),'[]'));
const batches = (await optional(path.join(output,'http-recovery.ndjson'),'')).trim().split('\n').filter(Boolean).map(JSON.parse);
for (const host of [collection,...batches].flat()) {
  const b=host.firstBlock;
  if (!b) continue;
  const name = host.host.replace(/[^a-z0-9.-]/gi,'')+' ('+b.source.replace(/[^\p{L}0-9 .-]/gu,'')+')';
  lines.push('- '+name+' · '+host.attempts+' solicitações · 403: '+(host.responses[403]||0)+' · 429: '+(host.responses[429]||0)+
    ' · primeira restrição na solicitação '+b.requestNumber+' após '+b.prior2xx+' respostas 2xx · intervalo anterior (ms): '+(b.gapMs??'—')+
    ' · espera indicada (ms): '+(b.retryAfterMs??'ausente')+' · novas solicitações após a restrição: '+b.startsAfterBlock);
}
for (const b of report.followUp?.balances || []) {
  if (previous.followUp.balances.some(old=>old.hours===b.hours)) continue;
  const br = t => new Date(t).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo'});
  lines.push('### Grupo inicial · '+b.hours+' h · corte em '+br(b.cutoff)+' (Brasília)',
    'Leituras comprovadas até o corte: '+b.recovered+'/'+b.items.length+'. Sem verificação de integridade: '+b.uncertain+'.',
    'Situação e tentativas observadas em '+br(b.observedAt)+' (Brasília).',
    ['Documento | Leitura até o corte | Tentativas | Situação | Decisão | Motivo',
      '---|---|---:|---|---|---',...b.items.map(i=>[i.name,i.readByCutoff===null ? 'incerta' :
        i.readByCutoff ? 'sim' : i.readingAt ? 'após o corte' : 'sem prova',
        i.observedAttempts ?? '—',i.observedStatus,i.observedDecision || '—',i.observedReason || '—'].join(' | '))].join('\n'));
}
const message = lines.join('\n\n')+'\n';
console.log(message);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,message);
await mkdir(output,{recursive:true});
await writeFile(path.join(output,'reading-audit.json'),JSON.stringify({...report,collection,batches},null,2)+'\n');
if (process.argv.includes('--apply')) {
  await mkdir(path.dirname(file),{recursive:true});
  const tmp=file+'.'+process.pid+'.tmp';
  await writeFile(tmp,JSON.stringify(report,null,2)+'\n');
  await rename(tmp,file);
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createHttpAudit } from '../src/lib/http-audit.mjs';
import { updateReadings, verifiedReading, normalizedFailure, followReadings } from '../src/lib/reading-diagnostics.mjs';

const hour=3600000, start=Date.parse('2026-12-24T01:00:00Z');
const at=h=>new Date(start+h*hour).toISOString();
const row={id:'f'.repeat(64),url:'https://example.org/doc',primeira_coleta:at(0),article_attempts:1,article_recovery_reason:'http_429'};
const body={documento_id:row.id,leitor:'sigpub_materia_original',recuperado_em:at(23),texto:'publicação integral '.repeat(10),
  url_original:row.url,url_artigo:row.url};
body.texto_sha256=createHash('sha256').update(body.texto).digest('hex');
const waiting={row,decision:'processando'};
function snapshot(hours, previous, ...observations) {
  return updateReadings({now:start+hours*hour,runId:'1',previous:previous?.records,observations});
}
test('o grupo fixo exclui entradas posteriores e conserva o primeiro balanço',()=>{
  const first={followUp:{startedAt:at(4),documents:[{id:row.id,name:'A'}],balances:[]}};
  const before={at:at(27),records:[]};
  assert.deepEqual(followReadings(first,before),first.followUp);
  const records=[{id:row.id,reading:{at:at(29)},status:'recuperado'},{id:'outro',reading:{at:at(6)}}];
  const one=followReadings(first,{at:at(31),records,runId:'r1'});
  assert.deepEqual(one.balances.map(b=>[b.hours,b.items.length,b.recovered]),[[24,1,0]]);
  const two=followReadings({followUp:one},{at:at(52),records,runId:'r2'});
  assert.deepEqual(two.balances.map(b=>[b.runId,b.recovered]),[['r1',0],['r2',1]]);
  assert.deepEqual(followReadings({followUp:two},{at:at(90),records:[]}),two);
  assert.equal(first.followUp.balances.length,0);
});
test('primeira execução após os dois cortes conserva prova no limite e sinaliza ausência e divergência',()=>{
  const first={followUp:{startedAt:at(0),documents:[{id:'a'},{id:'b'},{id:'c'}],balances:[]}};
  const records=[{id:'a',reading:{at:at(24)}},{id:'b',reading:{at:at(3)},integrityWarning:true}];
  const both=followReadings(first,{at:at(55),records});
  assert.deepEqual(both.balances.map(b=>[b.recovered,b.uncertain]),[[1,2],[1,2]]);
  assert.equal(followReadings({},{}),undefined);
});
test('uma consulta não registra URL, cookies nem resposta privada e não repete pedidos',async()=>{
  let time=1000, calls=0;
  const audit=createHttpAudit(()=>time);
  const response=new Response('secreto',{status:429,headers:{'Retry-After':'60','set-cookie':'secreto'}});
  const fetcher=audit.observe('MG',async()=>{calls++;time+=10;return response});
  assert.equal(await fetcher('https://example.org/secreto?q=secreto'),response);
  assert.equal(calls,1);
  assert.equal(audit.report()[0].firstBlock.retryAfterMs,60000);
  assert.ok(!JSON.stringify(audit.report()).includes('secreto'));
});
test('o limite do servidor é compartilhado entre diários e não contamina outro domínio',async()=>{
  let time=start;
  const audit=createHttpAudit(()=>time);
  await audit.observe('MG',async()=>new Response('ok'))('https://example.org/MG');
  time+=350;
  await audit.observe('PR',async()=>new Response('',{status:429,headers:{'retry-after':new Date(start+10000).toUTCString()}}))('https://example.org/PR');
  time+=200;
  await audit.observe('MG',async()=>new Response('',{status:403}))('https://example.org/MG');
  await audit.observe('MG',async()=>new Response('ok'))('https://other.example.org/doc');
  const [a,b]=audit.report();
  assert.deepEqual(a.firstBlock,{status:429,source:'PR',at:new Date(start+350).toISOString(),requestNumber:2,elapsedMs:350,prior2xx:1,gapMs:350,retryAfterMs:9650,startsAfterBlock:1});
  assert.equal(a.bySource.MG[403],1);
  assert.equal(b.firstBlock,null);
});
test('a medição mantém o erro de rede original e respeita a ordem de conclusão',async()=>{
  let clock=start, done;
  const a=createHttpAudit(()=>clock++);
  const slow=a.observe('MG',()=>new Promise(resolve=>{done=resolve}))('https://example.org/x');
  await a.observe('PR',async()=>new Response('',{status:429}))('https://example.org/y');
  done(new Response('',{status:403}));await slow;
  const error=new DOMException('timeout','TimeoutError');
  await assert.rejects(a.observe('MG',async()=>{throw error})('https://example.org/z'),e=>e===error);
  assert.equal(a.report()[0].firstBlock.status,429);
  assert.equal(a.report()[0].responses.timeout,1);
});
test('sem janela completa a taxa não é zero nem cem',()=>{
  const a=snapshot(23,undefined,waiting);
  assert.equal(a.summary.windows[0].percent,null);
  assert.equal(a.summary.windows[1].tooEarly,1);
  assert.equal(a.summary.older24,0);
});
test('o instante de recuperação vem da prova, inclusive se a próxima coleta demorar',()=>{
  const a=snapshot(10,undefined,waiting);
  const b=snapshot(52,a,{row,decision:'descartado',body});
  assert.deepEqual(b.summary.windows.map(w=>w.percent),[100,100]);
  assert.equal(b.records[0].elapsedMinutes,1380);
  assert.equal(b.summary.recoveredSinceLast,1);
  assert.equal(b.summary.after429,1);
  assert.equal(b.summary.newPending,0);
  assert.equal(snapshot(53,b,{row,decision:'descartado',body}).summary.recoveredSinceLast,0);
  assert.equal(b.records[0].firstReason,'http_429');
  const c=snapshot(53,b,{row,decision:'descartado',body});
  assert.deepEqual(c.records,b.records);
});
test('limites inclusivos de 24h e 48h e atraso fora das duas janelas',()=>{
  for (const [h,expected] of [[24,[1,1]],[48,[0,1]],[49,[0,0]]]) {
    const a=snapshot(1,undefined,waiting);
    const b=snapshot(50,a,{row,decision:'confirmado',body:{...body,recuperado_em:at(h)}});
    assert.deepEqual(b.summary.windows.map(w=>w.recovered),expected);
  }
});
test('barreira, troca editorial e desaparecimento não contam como texto recuperado',()=>{
  const a=snapshot(0,undefined,waiting);
  const b=snapshot(50,a,{row,decision:'descartado',method:'barreira_de_leitura'});
  assert.equal(b.summary.barriers,1);assert.equal(b.summary.windows[1].percent,0);
  assert.equal(b.records[0].nextAttemptAt,null);
  assert.equal(snapshot(50,a).summary.older48,1);
  assert.equal(snapshot(50,a,{row,decision:'confirmado'}).summary.recovered,0);
  assert.equal(snapshot(50,undefined,{row,decision:'descartado'}).records.length,0);
});
test('horário de revisão, título, leitor ausente, hash incorreto ou ID alheio não provam leitura',()=>{
  for (const changes of [{texto:''},{texto:'troca'},{leitor:''},{recuperado_em:at(32)},{documento_id:'b'},{url_artigo:'https://example.org/y'},{url_original:'https://example.org/y'}])
    assert.equal(verifiedReading(row,{...body,...changes},start+25*hour),null);
  assert.equal(verifiedReading({...row,article_text_sha256:'erro'},body,start+25*hour),null);
});
test('adiamento não infla tentativas, recuo não zera a idade e o registro não altera a fonte',()=>{
  const original=structuredClone(row);
  const deferred={...row,article_attempts:0,article_recovery_reason:'',article_queue_observation:{reason:'limite por fonte da rodada'}};
  const a=snapshot(6,undefined,{...waiting,row:deferred});
  assert.equal(a.records[0].recoveryAttempts,0);
  assert.equal(a.records[0].reason,'adiado');
  const b=snapshot(25,a,waiting,waiting);
  assert.equal(b.summary.older24,1);assert.equal(b.records[0].firstReason,'adiado');
  assert.equal(b.records[0].reason,'http_429');
  assert.deepEqual(row,original);
});
test('releitura sem prova não reabre o registro e alerta sobre a evidência ausente',()=>{
  const a=snapshot(2,undefined,waiting);
  const b=snapshot(26,a,{row,decision:'descartado',body});
  const c=snapshot(30,b,waiting);
  assert.equal(c.summary.integrityWarnings,1);
  assert.equal(c.records[0].status,'recuperado');
  assert.equal(c.summary.recoveredSinceLast,0);
  assert.equal(snapshot(30*24+27,b,{row,decision:'descartado',body}).records.length,0);
});
test('o diagnóstico distingue limite local, erro de rede e resposta do portal',()=>{
  assert.equal(normalizedFailure('SIGPub HTTP 429'),'http_429');
  assert.equal(normalizedFailure('http_403'),'http_403');
  assert.equal(normalizedFailure('SIGPub: HTML excede 8 MB'),'limite_documento');
  assert.equal(normalizedFailure('http_sem_resposta'),'sem_resposta');
  assert.equal(normalizedFailure('tentativa adiada pelo prazo'),'adiado');
});

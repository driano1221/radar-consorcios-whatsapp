import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sourceWindow,advanceCoverage,planCoverage,autoOcr} from '../src/lib/collection-window.mjs';
import {recoveryDue,pdfRecoveryDue} from '../src/lib/recovery-policy.mjs';
import {enrichArticle} from '../src/lib/article-enrichment.mjs';
import {planRecovery} from '../src/lib/recovery-queue.mjs';
import {readingAdmission} from '../src/lib/reading-admission.mjs';
import {documentaryCorrection} from '../src/lib/documentary-corrections.mjs';
import {observeRun} from '../src/lib/history.mjs';
import {selectUnseen,markSeen} from '../src/lib/dedupe.mjs';
import acts from '../config/recovered-acts.json' with {type:'json'};
import cohort from '../config/registry-review-20261223.json' with {type:'json'};
import {historicalRegistration} from '../src/lib/registry-audit.mjs';

test('intervalo de 8h57 e atraso de dez dias mantêm sobreposição sem repetir observação nem recibo',()=>{
  const t=new Date('2026-12-23T03:25:05.559Z'),s={seen:{},pending:{}};
  const news={url:'https://example.org/ato/1',title:'Contrato de rateio publicado',publishedAt:t.toISOString(),classification:{score:8,category:'RATEIO'}};
  advanceCoverage(s,planCoverage([{name:'SAPL',status:'ok'}],t));
  const later=new Date('2026-12-23T12:22:39.201Z');
  assert.ok(sourceWindow(s,'SAPL',later,168).since<=t);
  const delayed=sourceWindow(s,'SAPL',new Date(+t+240*3600000),168);
  assert.equal(+delayed.since,+t-3600000);
  assert.ok(sourceWindow(s,'SAPL',new Date(+t+400*3600000),168).uncoveredMs>0);
  observeRun(s,[news],[],5,t); markSeen(s,news,t.toISOString());
  const prior=JSON.stringify(s.seen);
  observeRun(s,[{...news,url:news.url+'?utm_source=segunda'}],[],5,later);
  assert.equal(Object.keys(s.observations).length,1);
  assert.equal(selectUnseen([news],s).length,0);
  assert.equal(JSON.stringify(s.seen),prior);
});

test('falha, fonte parcial ou duplicada com diagnóstico ruim não avançam a última coleta íntegra',()=>{
  const health=[{name:'CIGA',status:'ok'},{name:'CIGA',status:'error'},{name:'SAPL',status:'ok',limited:true},
    {name:'MG',status:'degraded'},{name:'RN',status:'ok'}];
  const now=new Date(),plan=planCoverage(health,now,['MG','RN']);
  assert.deepEqual(Object.keys(plan),['RN']);
  const state={};
  advanceCoverage(state,plan,['RN']);advanceCoverage(state,{RN:new Date(0).toISOString()},['RN']);
  assert.deepEqual(state.collectionThrough,plan);
  assert.throws(()=>advanceCoverage(state,{externa:'2026'}));
});

test('o PDF digitalizado fica com o leitor PDF e recebe OCR automático somente no orçamento',()=>{
  const p={url:'https://example.org/doc',article_recovery_reason:'ocr_pendente',decisao_base:'processando',
    triagem_automatica:{status:'processando'},article_next_attempt_at:'2026-12-24T01:00:00Z'};
  assert.equal(recoveryDue(p),false);
  assert.equal(pdfRecoveryDue(p,{now:Date.parse(p.article_next_attempt_at)-1}),false);
  assert.equal(pdfRecoveryDue(p,{now:Date.parse(p.article_next_attempt_at)}),true);
  assert.equal(pdfRecoveryDue({...p,triagem_automatica:undefined},{previous:{tentado_em:'2026-12-23T00:00:00Z',
    situacao:'ocr_pendente',tentativas:1},retryFailed:true,now:Date.parse(p.article_next_attempt_at)}),true);
  assert.equal(autoOcr(p,false,[1,2],2),true);
  assert.equal(autoOcr(p,false,[1,2],1),false);
  assert.equal(autoOcr({},false,[1],20),false);
  assert.equal(autoOcr(p,false,[],20),false);
});

test('a fila de doze mantém limite de três por fonte e prioridade da espera',()=>{
  const rows=Array.from({length:14},(_,i)=>({id:String(i).padStart(2,'0'),url:'https://s'+(i%4)+'.gov.br/'}));
  const q=planRecovery(rows.reverse(),{limit:12,pendingTriage:true});
  assert.equal(q.selected.length,12);assert.equal(q.deferred.size,2);
  assert.equal(q.selected[0].id,'00');
});

test('recuperação da AMM usa camada SVG da mesma publicação e não confunde título com a íntegra', async()=>{
  const url='https://amm.diariomunicipal.org/publicacao/1969922/';
  const news={url,kind:'news',title:'Lei de orçamento'};
  const img='<img src="https://cdn-amm.diariomunicipal.org/publicacoes-pdf/2026/12/22/3538_1969922/ab-cd/p-0.svg">';
  const attempt=async(n,onFailure)=>enrichArticle(news,{requireOriginal:true,onFailure,fetchImpl:async u=>String(u)===url ?
    new Response('<div id="publication-text">'+img.repeat(n)+'</div>',{headers:{'content-type':'text/html'}}):
    new Response('<svg><text>'+('Autorização de participação em consórcio público. '.repeat(4))+'</text></svg>',{headers:{'content-type':'image/svg+xml'}})});
  const read=await attempt(1);assert.equal(read.articleReader,'amm_mt_svg_textual');
  let failure;
  assert.equal((await attempt(61,(_,reason)=>failure=reason)).rawText,undefined);
  assert.equal(failure,'limite_paginas_svg');
  assert.ok(readingAdmission({id:'1',url,article_recovery_reason:failure,article_attempts:1,article_attempted_at:new Date().toISOString()}));
});

test('modelo com município em branco e proposta do Executivo não comprovam ingresso',()=>{
  for(const body of ['XX de setembro de 2026. Projeto de lei que ratifica o instrumento. Município de XXXXX.',
    'GABINETE DO PREFEITO PROJETO DE LEI 001 Autoriza o município a participar do consórcio. Justificativa']) {
    assert.equal(documentaryCorrection('',body)?.proofKind,'documentary_exclusion');
  }
});

test('processos da mesma edição têm provas distintas e acervo anterior continua bloqueado',()=>{
  const table=Object.entries(acts);
  for(const [id,a] of table) {
    assert.match(a.proof,/^[0-9a-f]{64}$/);
    assert.ok(a.bodyHash || (a.pageHash && (a.pdfHash||a.htmlHash)));
    if(Object.hasOwn(cohort.pending,id)) {
      assert.ok(cohort.pending[id]);assert.ok(historicalRegistration({id}));
    }
  }
  const joint=table.filter(([,r])=>['1207977','1217718','1214503'].includes(r.process));
  assert.equal(joint.length,3);
  assert.equal(new Set(joint.map(([,r])=>r.pdfHash)).size,1);
  assert.equal(new Set(joint.map(([,r])=>r.proof)).size,3);
});

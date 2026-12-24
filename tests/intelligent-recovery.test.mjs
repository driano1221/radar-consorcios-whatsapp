import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {hostRecovery} from '../src/lib/host-recovery.mjs';
import {createHttpAudit} from '../src/lib/http-audit.mjs';
import {fetchWithRetry} from '../src/lib/http.mjs';
import {planRecovery} from '../src/lib/recovery-queue.mjs';
import {recoveryAttempt} from '../src/lib/recovery-policy.mjs';
import {readAmmBatch,cdnPermission} from '../src/lib/amm-batches.mjs';
import {archiveOptions,embeddedArticle,readPayment} from '../src/lib/recovery-readers.mjs';
import {browserReader} from '../src/lib/public-render.mjs';
import {enrichArticle} from '../src/lib/article-enrichment.mjs';
import {documentaryCorrection} from '../src/lib/documentary-corrections.mjs';
import {refineMetadata} from '../src/lib/metadata-evidence.mjs';
import {decideSimpleTriage} from '../src/lib/simple-triage.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const title='Consórcio lança programa regional integrado de vacinação';
const url='https://www.jornalpontagrossa.com.br/noticia/1/saude';
const articleBody='Texto de teste sobre vacinação intermunicipal e atendimento ao cidadão. '.repeat(9).trim();
const html=s=>new Response(s,{headers:{'content-type':'text/html'}});
test('429 respeita Retry-After compartilhado e distingue adiamento da tentativa real',async()=>{
  let t=1700000000000,calls=0;
  const gate=hostRecovery({},()=>t),audit=createHttpAudit(()=>t,gate);
  const transport=audit.observe('MG',async()=>{calls++;return new Response('',{status:429,headers:{'retry-after':'14400'}})});
  assert.equal((await fetchWithRetry(url,{fetchImpl:transport})).status,429);
  await assert.rejects(fetchWithRetry(url+'2',{fetchImpl:transport}),{code:'HOST_PAUSED'});
  assert.equal(calls,1);assert.equal(audit.report()[0].attempts,1);
  const paused=hostRecovery(JSON.parse(JSON.stringify(gate.pauses)),()=>t);
  assert.equal(paused.until('https://outro.org/'),0);
  const row=recoveryAttempt({triagem_automatica:{status:'processando'}},{reason:'http_429',now:new Date(t).toISOString(),waitUntil:paused.until(url)});
  assert.equal(Date.parse(row.article_next_attempt_at),t+14400000);
  t+=14400000;assert.equal(paused.until(url),0);
});
test('recuo local não ocupa vaga e os primeiros de cada servidor têm vez',()=>{
  const rows=['a','a','a','a','b','c'].map((h,i)=>({id:String(i),url:'https://'+h+'.org/',titulo:title}));
  const q=planRecovery(rows,{limit:5,pendingTriage:true,interleave:true,paused:u=>u.includes('c.org')});
  assert.deepEqual(q.selected.map(r=>r.id),['0','4','1','2']);
  assert.match(q.deferred.get('5'),/recuo/);assert.match(q.deferred.get('3'),/fonte/);
});
const item={catalogId:'a'.repeat(64),url:'https://amm.diariomunicipal.org/publicacao/123/'};
const pageSet=n=>'<div id="publication-text">'+Array.from({length:n},(_,i)=>'<img src="https://cdn-amm.diariomunicipal.org/publicacoes-pdf/2026/12/23/1_123/abc/p-'+i+'.svg">').join('')+'</div>';
const page=async()=>new Response('<svg><text>'+articleBody+'</text></svg>');
test('restrição do CDN interrompe o lote antes da primeira página',async()=>{
  const checkAccess=cdnPermission(),seen=[];
  const fetchImpl=async url=>{seen.push(url);return new Response('',{status:403});};
  for(const count of [116,132])await assert.rejects(readAmmBatch(pageSet(count),item,{cache:{},fetchImpl,checkAccess}),{httpStatus:403});
  assert.deepEqual(seen,['https://cdn-amm.diariomunicipal.org/robots.txt']);
});
test('anexo interrompido retoma sem repetir uma página e sem publicar texto parcial',async()=>{
  const cache={},opts={cache,fetchImpl:page,limit:1,deadline:Date.now()+30000};
  const partial=await readAmmBatch(pageSet(61),item,opts);
  assert.deepEqual(partial,{partial:true});
  assert.equal(cache[item.catalogId].pages.length,1);
  let resumed;
  await readAmmBatch(pageSet(61),item,{...opts,fetchImpl:u=>{resumed=u;return page()}});
  assert.match(resumed,/p-1\.svg$/);
  cache[item.catalogId].pages[0]='adulterada';
  await assert.rejects(readAmmBatch(pageSet(61),item,opts),/integridade/);
  assert.deepEqual(cache,{});
});
test('anexo com páginas misturadas, ausentes ou excedentes não é liberado',async()=>{
  for(const h of [pageSet(181),pageSet(132).replace('p-3.svg','p-4.svg'),pageSet(116).replace('1_123','1_456')])
    await assert.rejects(readAmmBatch(h,item,{cache:{},fetchImpl:page}),/AMM-MT/);
});
test('somente uma sequência completa de páginas reais do leitor forma um texto',async()=>{
  const cache={},h=pageSet(61);let read;
  for(let i=0;i<61;i++)read=await readAmmBatch(h,item,{cache,fetchImpl:page,limit:1,deadline:Date.now()+5000});
  assert.equal(read.rawText.match(/\[Página /g).length,61);assert.deepEqual(cache,{});
});
const path='/novo/EXECUTIVO/despesas/pagamento/2024/1492/9/55';
const paymentUrl='https://portal.ro.leg.br'+path;
const payment={ANO:2024,PKEMP:1492,PKEMP_PAGAMENTO:1492,NUMSUB:9,NEMPG:416,DTPAG:'2024-10-23',
  CATEC:'Rateio pela participação em consórcio',NOME:'Consórcio Intermunicipal de Teste',OBJETO_PAGAMENTO:'Serviço documentado',dados_financeiro:'privado'};
const response=r=>"<div id=app data-page='"+JSON.stringify({component:'Despesa/Pagamentos/Show',url:path,
  props:{entidadeRota:'EXECUTIVO',route_data:{path},pagamento:[r],auth:'restrito'}})+"'></div>";
test('pagamento Inertia vinculado à rota e ao empenho exclui dados financeiros e distingue data de indexação',()=>{
  const rawText=readPayment(response(payment),paymentUrl);
  assert.match(rawText,/2024-10-23/);assert.doesNotMatch(rawText,/privado|restrito/);
  for(const r of [{...payment,NUMSUB:8},{...payment,DTPAG:'2024-02-30'},{...payment,PKEMP_PAGAMENTO:51}])
    assert.equal(readPayment(response(r),paymentUrl),null);
  assert.equal(readPayment(response(payment),paymentUrl+'0'),null);
  const doc={title:'Detalhes do Pagamento',rawText,url:paymentUrl,kind:'news',publishedAt:'2026-12-23'};
  assert.equal(decideSimpleTriage(doc).method,'filtro_de_data');
  assert.equal(decideSimpleTriage({...doc,editorialDecision:'confirmar_evento'}).method,'revisao_documental');
});
test('um artigo embarcado precisa de identidade e não pode ser trecho de assinatura',()=>{
  const a={'@type':'NewsArticle',url,headline:title,articleBody};
  const read=data=>embeddedArticle('<script type="application/ld+json">'+JSON.stringify(data)+'</script>',url,title);
  assert.equal(read(a),articleBody);
  for(const x of [{...a,url:url+'2'},{...a,headline:'Outro ato'},{...a,articleBody:articleBody+'…'},{...a,isAccessibleForFree:false}])
    assert.equal(read(x),null);
});
test('navegador restrito a uma página pública dinâmica sem captcha, sem visitar 403 ou 429',async()=>{
  let visits=0;
  const renderPublic=browserReader({render:async()=>{visits++;return '<link rel="canonical" href="'+url+'"><article><h1>'+title+'</h1><p>'+articleBody+'</p></article>'}});
  const shell='<div id="root"></div><script src="/app.js"></script>';
  const row={url,title,kind:'news'};
  const read=fetchImpl=>enrichArticle(row,{fetchImpl,renderPublic,readability:()=>'',trafilatura:()=>''});
  for(const code of [403,429])await read(async()=>new Response('',{status:code}));
  await read(async()=>html(shell+'<form id=challenge-form></form>'));
  await renderPublic({...row,url:'https://example.com/page'},shell);
  assert.equal(visits,0);
  assert.equal((await read(async()=>html(shell))).articleReader,'chrome_publico');
  await read(async()=>html(shell));assert.equal(visits,1);
});
test('a fonte alternativa fica separada e a cópia só vale para mesmo endereço, data, título e hash',()=>{
  const row={id:'1',url,titulo:title,data_noticia_original:'2026-12-22'};
  const b={id:'2',url:url+'/outra',titulo:title,data_noticia_original:'2026-12-22'};
  const doc={documento_id:b.id,url_original:b.url,url_artigo:b.url,leitor:'publico',recuperado_em:'2026-12-23',texto:articleBody,texto_sha256:sha(articleBody)};
  const check=()=>archiveOptions(row,new Map([[b.id,b]]),new Map([[b.id,doc]]));
  assert.deepEqual(check().leads,['2']);assert.ok(!check().copy);
  doc.url_artigo=url;assert.ok(check().copy);
  b.data_noticia_original='2026-01-01';assert.ok(!check().copy);
  b.data_noticia_original=row.data_noticia_original;doc.texto+='x';assert.ok(!check().copy);
});
const body='Ponta Grossa fixou em R$ 1.230,00 a contribuição ao Consórcio Intermunicipal de Saúde dos Campos Gerais (CimSaúde) para o contrato de rateio de 2027. O Decreto nº 15/2026, publicado nesta quarta-feira no Diário Oficial do Município, entra em vigor em janeiro.';
test('contribuição fixada por decreto é finanças, sem presumir assinatura, projeto ou execução',()=>{
  const d=documentaryCorrection('Contribuição',body);
  assert.equal(d.category,'FINANÇAS');assert.match(d.stage,/sem comprovação/);
  for(const bad of ['não fixou','projeto fixou','poderia fixar','autorizou','se fixou'])
    assert.notEqual(documentaryCorrection('',body.replace('fixou',bad))?.proofKind,'published_contribution');
  assert.notEqual(documentaryCorrection('Decreto revogado',body)?.proofKind,'published_contribution');
});
test('UF pelo município autor, com nome e sigla coincidentes e integridade',()=>{
  function check(text,hash=sha(text)){
    const unknown={status:'ausente',value:''};
    const metadata={names:[],uf:{...unknown},municipality:{...unknown},consortium:{...unknown},warnings:[],accepted:false};
    refineMetadata({id:'1',metadata,url,baseDecision:'confirmado'},{documento_id:'1',url_artigo:url,texto:text,texto_sha256:hash});
    return metadata;
  }
  const good=check(body);assert.equal(good.accepted,true);assert.equal(good.uf.value,'PR');
  assert.equal(check(body,'x').accepted,false);
  assert.equal(check(body.replace('Ponta Grossa','Santa Maria')).accepted,false);
  assert.equal(check(body.replace('CimSaúde','OUTRO')).accepted,false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {confirmedMetadata,identityIndex,recordedContractClause,applyDocumentCheck} from '../src/lib/confirmed-metadata.mjs';
import {planRecovery} from '../src/lib/recovery-queue.mjs';
import {enrichArticles} from '../src/lib/article-enrichment.mjs';

const registry=identityIndex([]);
const sc={ufs:['SC'],basis:'catálogo'};
const item={title:'CONTRATO DE RATEIO - CISAMOSC 2027', evidence:'Entre si celebram o Consórcio Público Interfederativo de Saúde do Oeste de Santa Catarina e o Município de Lacerdópolis/SC.',url:'https://diariomunicipal.sc.gov.br/atos/9053983'};
test('liga nome completo e município contratante com UF; conserva a prova',()=>{
  const m=confirmedMetadata(item,{},sc,registry);
  assert.equal(m.accepted,true);
  assert.equal(m.municipality.value,'Lacerdópolis');
  assert.equal(m.consortium.value,'Consórcio Público Interfederativo de Saúde do Oeste de Santa Catarina');
  assert.equal(m.consortium.basis,item.url);
});
test('sigla ambígua, sede e revisão divergente não completam cadastro',()=>{
  const dup=identityIndex([{id:'a',nome:'Entidade A',sigla:'CIX'},{id:'b',nome:'Entidade B',sigla:'CIX'}]);
  const m=confirmedMetadata({title:'CIX',consortium:'CIX',evidence:'sede no Município de Florianópolis/SC'}, {},sc,dup);
  assert.ok(m.warnings.length);
  assert.equal(m.municipality.value,'');
  assert.equal(m.accepted,false);
  assert.equal(confirmedMetadata(item,{},sc,registry,true).consortium.value,'');
  assert.equal(confirmedMetadata({...item,editorialReview:{facts:{consorcio:'Outra entidade'}}},{},sc,registry).consortium.value,'Outra entidade');
  assert.equal(confirmedMetadata({title:'CISAMOSC'}, {},{ufs:['RS']},registry).consortium.value,'');
});
test('aprende nomes do catálogo quando o trecho atribui o ato e delimita o nome',()=>{
  const nome='Consórcio Intermunicipal de Saúde do Vale';
  const reg=identityIndex([{id:'vale',nome,sigla:'CSV'}]);
  const metadata=evidence=>confirmedMetadata({evidence,url:'https://example.org/ato'},{},sc,reg);
  assert.equal(metadata(nome+' aprovou a medida.').consortium.status,'documentado');
  assert.equal(metadata(nome+' do Oeste aprovou a medida.').consortium.value,'');
  assert.equal(metadata('Consulta sobre '+nome+'.').consortium.value,'');
});
test('conferência de documento exige ID, URL, hash e preserva correção humana',()=>{
  const texto=item.evidence, sha256=createHash('sha256').update(texto).digest('hex');
  const stored={texto,texto_sha256:sha256,url_artigo:item.url};
  const check={id:'id',url:item.url,sha256,name:'Consórcio Público Interfederativo de Saúde do Oeste de Santa Catarina',city:'Lacerdópolis',uf:'SC'};
  const doc={...item,id:'id',metadata:confirmedMetadata(item,{},sc,registry)};
  applyDocumentCheck(doc,stored,check,false);
  assert.equal(doc.metadata.municipality.basis,check.url);
  applyDocumentCheck(doc,{...stored,texto:texto+' alterado'},check,false);
  assert.equal(doc.metadata.accepted,false);
  const revised={...item,editorialReview:{facts:{municipio:'Outro'}},id:'id'};
  revised.metadata=confirmedMetadata(revised,{},sc,registry);
  applyDocumentCheck(revised,stored,check,false);
  assert.equal(revised.metadata.municipality.value,'Outro');
  assert.equal(revised.metadata.accepted,false);
});
test('leitura devida mais antiga mantém lugar, cotas e recuo preservados',()=>{
  const rows=Array.from({length:7},(_,i)=>({id:String(i),url:'https://'+(i<4?'a':'b')+'.example/doc',primeira_coleta:'2026-12-0'+(i+1),ultima_coleta:'2026-12-10',titulo:'ato'}));
  const q=planRecovery(rows.reverse(),{limit:5,pendingTriage:true});
  assert.deepEqual(q.selected.map(r=>r.id),['0','1','2','4','5']);
  assert.equal(q.deferred.get('3'),'limite por fonte da rodada');
  assert.equal(q.deferred.get('6'),'limite de documentos da rodada');
});
test('íntegra só complementa a identificação no instrumento único e no documento correto',()=>{
  const clause='que entre si celebram o Consórcio Intermunicipal de Saúde e o Município de Laje/BA.';
  const stored={texto:clause,url_artigo:'https://example.org/instrumento'};
  assert.match(recordedContractClause({categoryFamily:'RATEIO'},stored),/Município de Laje/);
  assert.equal(recordedContractClause({categoryFamily:'RATEIO'},{...stored,texto:clause+clause}),'');
  assert.equal(recordedContractClause({categoryFamily:'RATEIO',documentParentId:'pai'},stored),'');
});
test('um trecho longo não substitui a primeira tentativa de ler o original pendente',async()=>{
  const a={kind:'news',url:'https://example.org/noticia',title:'ato',summary:'trecho longo '.repeat(200)};
  const seen=[];
  const r=await enrichArticles([a],{requireOriginal:true,includeUnsignaled:true,onAttempt:item=>seen.push(item.url),
    fetchImpl:async()=>new Response('',{status:403})});
  assert.deepEqual(seen,[a.url]);
  assert.equal(r.missingText[0].reason,'http_403');
});

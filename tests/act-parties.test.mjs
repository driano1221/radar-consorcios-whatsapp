import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {applyActParties} from '../src/lib/act-parties.mjs';
import history from '../config/consortium-name-history.json' with {type:'json'};
import reviews from '../config/confirmed-party-reviews.json' with {type:'json'};

const current='Consórcio Intermunicipal Multifinalitário dos Municípios do Oeste Potiguar';
const clause='PARTES: '+current+' – CIMOP, CNPJ nº 15.185.079/0001-40; e Município de Felipe Guerra/RN, CNPJ nº 08.349.086/0001-74.';
const field = value=>({value,status:'a conferir'});
function record(evidence,extra={}) {
  return {id:'fixture',baseDecision:'confirmado',url:'https://www.diariomunicipal.com.br/femurn/materia/teste',
    evidence,publishedAt:'2026-12-10',metadata:{names:[],warnings:[],accepted:false,uf:field('RN'),consortium:field(''),municipality:field('')},...extra};
}
test('identifica o município depois do consórcio e liga o nome ao protocolo pelo CNPJ da parte',()=>{
  const item=record(clause);applyActParties(item);
  assert.equal(item.metadata.parties.city,'Felipe Guerra');
  assert.equal(item.metadata.parties.cnpj,'15185079000140');
  assert.equal(item.metadata.parties.nameSource,history.orgs['15185079000140'].change.source);
  assert.equal(item.metadata.parties.name,current);
});
test('inversão, citação antiga, múltiplos entes, sede, UF, minuta e bloqueios não autorizam promoção',()=>{
  for(const item of [record(clause.replace('15.185.079/0001-40','08.349.086/0001-74')),
    record('Convênio anterior. '+clause),record(clause+' '+clause.replace('Felipe Guerra','Upanema')),
    record(clause.replace('e Município de','com sede no Município de')),record(clause.replace('/RN','/SP')),
    record('Minuta. '+clause),record(clause,{publishedAt:'2019-04-01'}),record(clause,{splitPublication:true}),
    record(clause,{editorialReview:{facts:{municipios:['A','B']}}})]) {
    applyActParties(item);assert.equal(item.metadata.accepted,false,item.evidence);
  }
  const held=record(clause);applyActParties(held,undefined,{identityHold:true});assert.equal(held.metadata.accepted,false);
});
test('CNPJ distingue consórcios homônimos; UF do diário sozinha não basta',()=>{
  const text='CONTRATANTE: MUNICÍPIO DE ITAPERUÇU CONTRATADO: CONSÓRCIO INTERMUNICIPAL PARA GESTÃO DE RESÍDUOS SÓLIDOS URBANOS CNPJ: 04.762.909/0001-38 OBJETO: rateio.';
  for(const [evidence,expected] of [[text,true],[text.replace(' CNPJ: 04.762.909/0001-38',''),false]]){
    const item=record(evidence);item.metadata.uf=field('PR');applyActParties(item);assert.equal(item.metadata.accepted,expected);
  }
});
test('conferência vinculada à edição, evidência e revisão; não migra entre atos',()=>{
  assert.equal(new Set(reviews.map(r=>r.id)).size,32);
  const item=record(clause,{id:reviews[0].id,url:reviews[0].url});
  applyActParties(item);assert.equal(item.metadata.accepted,false);
  const another=record('',{url:'https://www.diariomunicipal.com.br/femurn/materia/outro'});
  const stored={texto:clause,texto_sha256:createHash('sha256').update(clause).digest('hex'),url_artigo:item.url};
  applyActParties(another,stored);assert.equal(another.metadata.accepted,false);
  applyActParties(another,{...stored,url_artigo:another.url,texto_sha256:'errado'});assert.equal(another.metadata.accepted,false);
});
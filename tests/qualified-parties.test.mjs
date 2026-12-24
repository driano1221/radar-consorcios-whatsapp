import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {applyActParties} from '../src/lib/act-parties.mjs';
import {publicationBlock} from '../src/lib/publication-index.mjs';
import {historicalRegistration,registryFingerprint,auditRegistry} from '../src/lib/registry-audit.mjs';
import {qualifiedParties} from '../src/lib/qualified-parties.mjs';
import reviews from '../config/act-scope-reviews.json' with {type:'json'};
import cohort from '../config/registry-review-20261223.json' with {type:'json'};

const org='Consórcio Público Interfederativo de Saúde do Oeste de Santa Catarina';
const url='https://diariomunicipal.sc.gov.br/atos/99999999';
const digest=s=>createHash('sha256').update(s).digest('hex');
const title='Contrato de rateio nº 508/2028 que entre si celebram o '+org+' e o Município de Joinville/SC';
const agreement=title+' O '+org+', pessoa jurídica de direito público, inscrito no CNPJ nº 01.336.261/0001-40, com sede em Chapecó/SC, representado pelo prefeito de Irani, denominado consórcio e o Município de Joinville, inscrito no CNPJ sob o nº 83.169.623/0001-10.';
const field=value=>({value,status:'a conferir'});
function sample(text=agreement,category='RATEIO') {
  const id=digest(url);
  const item={id,url,links:[],category,baseDecision:'confirmado',publishedAt:'2028-01-01',evidence:text.slice(0,120),
    metadata:{accepted:false,warnings:['Município cadastrado diverge da parte identificada no ato.'],
      names:[org],consortium:field(org),uf:field('SC'),municipality:field('Chapecó')}};
  const stored={texto:text,documento_id:id,url_artigo:url,texto_sha256:digest(text)};
  return {item,stored};
}

test('ato inédito exige município na qualificação e no título, sem confundir representante e sede',()=>{
  const {item,stored}=sample();
  applyActParties(item,stored);
  assert.ok(item.metadata.accepted);
  assert.equal(item.metadata.municipality.value,'Joinville');
  assert.equal(item.metadata.parties.territory.sede,'Chapecó');
  assert.equal(item.metadata.parties.cnpj,'01336261000140');
  assert.ok(!JSON.stringify(item.metadata).includes('Irani'));
  assert.ok(!historicalRegistration(item));
});

test('recusa contraprovas de identidade, múltiplos contratos, minuta e UF contraditória',()=>{
  for(const text of [
    agreement.replace('Joinville/SC','Joinville/PR'),agreement.replace('Joinville/SC','Blumenau/SC'),
    agreement.replace('01.336','01.337'),agreement.replace('83.169','83.168'),
    agreement.replace('01.336.261/0001-40','83.169.623/0001-10'),
    agreement.replaceAll(org,'Consórcio Municipal Exemplo'), 'Minuta '+agreement,
    agreement+' Contrato de rateio nº 509/2028',agreement+' Que entre si celebram o outro consórcio e o município de Blumenau/SC.',
  ]) {
    const {item,stored}=sample(text);
    applyActParties(item,stored);
    assert.equal(item.metadata.accepted,false,text);
  }
});

test('atos anteriores, revisão humana, conflito e integridade prevalecem',()=>{
  for(const mutate of [
    (i,t)=>t.texto+=' alteração',(i,t)=>t.url_artigo+='0',(i,t)=>t.documento_id='outro',
    i=>i.editorialReview={facts:{municipio:'Irani'}}, i=>i.metadata.municipality.status='revisado',
    i=>i.metadata.warnings.push('Divergência de UF'),i=>i.links=[{status:'conflito'}],
    i=>i.links=[{taxId:'42499226000129',status:'vínculo'}],i=>i.baseDecision='descartado',
    i=>i.documentParentId='boletim',i=>i.evidence='prova de outro contrato',
  ]){
    const {item,stored}=sample();
    mutate(item,stored);
    applyActParties(item,stored);
    assert.equal(item.metadata.accepted,false,mutate.toString());
  }
  const {item,stored}=sample();
  applyActParties(item,stored,{identityHold:true});
  assert.equal(item.metadata.accepted,false);
  item.metadata.accepted=true;
  const prior=structuredClone(item);
  applyActParties(item,stored);
  assert.deepEqual(item,prior);
});

test('instrução nova do órgão de inspeção não faz da cidade do diário uma parte',()=>{
  const text='Instrução Normativa 98/2028. O Presidente do Consórcio Público Intermunicipal de Desenvolvimento do Território Nordeste do Paraná – CODENOP, no uso de suas atribuições, resolve: Art. 1º Verificação do serviço de inspeção municipal SIM/CODENOP.';
  for(const [body,pass] of [[text,true],[text.replace('CODENOP,','OUTRO,'),false],[text.replace('Presidente','Visitante'),false]]){
    const {item,stored}=sample(body,'ATUAÇÃO');
    item.url=stored.url_artigo='https://www.diariomunicipal.com.br/amp/materia/ACFE';
    Object.assign(item.metadata,{names:[],uf:field('PR'),municipality:field('Curitiba'),warnings:[]});
    applyActParties(item,stored);
    assert.equal(item.metadata.accepted,pass);
    if(pass)assert.equal(item.metadata.municipality.status,'não aplicável');
  }
});

test('lei municipal inédita exige sanção, autor, UF, denominação e sigla no artigo',()=>{
  const law='Prefeito de Joinville, a Câmara Municipal aprovou e eu sanciono a seguinte lei. Art. 1º Fica ratificada a alteração do protocolo do Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Meio Ambiente – CIDEMA, conforme anexo do projeto.';
  for(const [text,pass] of [[law,true],[law.replace('Joinville','Irani'),false],[law.replace('sanciono','proponho'),false],[law.replace('CIDEMA','CIDES'),false]]){
    const {item,stored}=sample(text,'GOVERNANÇA');
    Object.assign(item.metadata,{names:[],municipality:field('Joinville'),warnings:[]});
    applyActParties(item,stored);
    assert.equal(item.metadata.accepted,pass);
    if(pass)assert.equal(item.metadata.parties.cnpj,'03455536000190');
  }
});

test('as 31 leituras do piloto dependem da prova e não autorizam alerta nem resumo',()=>{
  assert.equal(Object.keys(reviews).length,31);
  for(const id of Object.keys(reviews)) {
    const {item}=sample();
    item.id=id;
    assert.equal(qualifiedParties(item,null,()=>null),undefined);
    const index=new Map([[id,{url,record:{...item,editorialReview:{evidence:'prova'}}}]]);
    for(const channel of ['alert','weekly'])
      assert.match(publicationBlock(index,{url,weeklyEvidence:{documentId:id,evidence:'prova'}},channel),/Revisão cadastral/);
  }
  assert.ok(historicalRegistration({url:'https://diariomunicipal.sc.gov.br/atos/9173997?utm_source=teste'}));
});

test('auditoria detecta troca de município, perda de decisão e registros faltantes',()=>{
  assert.equal(Object.keys(cohort.pending).length,327);
  assert.equal(Object.keys(cohort.confirmed).length,250);
  assert.equal(auditRegistry(new Map()).length,577);
  const {item,stored}=sample();
  applyActParties(item,stored);
  const key=registryFingerprint(item);
  assert.ok(key);
  item.metadata.municipality.value='Irani';
  assert.notEqual(registryFingerprint(item),key);
  item.metadata.accepted=false;
  assert.equal(registryFingerprint(item),'');
});

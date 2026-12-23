import test from 'node:test';
import assert from 'node:assert/strict';
import {identityFor,historyRows,historyCsv,validLocation,validCompanyId} from '../src/lib/consortium-history.mjs';
import {newsRecord,newsCsv} from '../dashboard/src/news-view.mjs';
import {publicationBucket} from '../dashboard/src/triage-model.mjs';
import audit from '../config/confirmed-identity-audit.json' with {type:'json'};
import baseline from '../config/confirmed-baseline-20261223.json' with {type:'json'};

const name='Consórcio Público Intermunicipal de Desenvolvimento Sustentável do Triângulo Mineiro e Alto Paranaíba';
function document(label=name,uf='MG',city='Uberlândia'){
  return {id:'documento',url:'https://example.org/ato',baseDecision:'confirmado',category:'ATUAÇÃO',
    metadata:{accepted:true,names:[label],warnings:[],consortium:{value:label},uf:{value:uf},
      municipality:{value:city,status:city?'documentado':'não aplicável'}}};
}

test('CNPJ validado exige dígitos, fonte, UF e observação ou publicação rastreável',()=>{
  assert.ok(!validCompanyId('00000000000000'));
  assert.ok(!validCompanyId('19526155000195'));
  for(const row of historyRows()){
    assert.ok(validCompanyId(row.cnpj),row.name);
    assert.match(row.source,/^https:\/\//);
    assert.match(row.uf,/^[A-Z]{2}$/);
    assert.match(row.observed || row.published,/^\d{4}-\d\d-\d\d$/);
    assert.ok(row.name.trim());
  }
  assert.ok(historyCsv().includes('vigente_desde'));
  assert.ok(historyCsv().includes('CONSOP'));
  assert.ok(historyCsv().includes('CIMOP'));
});

test('CIDES só liga nome completo e UF. Grafia aproximada e sigla isolada não são prova',()=>{
  const doc=document();
  const previous=structuredClone(doc);
  const identity=identityFor(doc);
  assert.equal(identity.cnpj,'19526155000194');
  assert.deepEqual(doc,previous);
  for(const other of [document('CIDES'),document(name.replace('Mineiro e','Mineiroe')),
      document(name,'SP','Santos'),document(name,'MG','Santos')])
    assert.equal(identityFor(other).cnpj,undefined);
  doc.metadata.identity=identity;
  assert.equal(newsRecord(doc).cnpj,'19526155000194');
  assert.ok(newsCsv([doc]).includes(identity.source));
  assert.equal(publicationBucket(doc),'accepted');
});

test('CIDEMA exige a UF do ato e distingue as duas pessoas jurídicas',()=>{
  const label='Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Meio Ambiente';
  assert.equal(identityFor(document(label,'SC','São Domingos')).cnpj,'03455536000190');
  assert.equal(identityFor(document(label,'GO','São Domingos')).cnpj,'54786010000123');
  assert.ok(!identityFor(document('CIDEMA','SC','São Domingos')).cnpj);
  assert.ok(!validLocation('São Domingos/GO','SC'));
  assert.ok(!validLocation('São Domingos',''));
  assert.ok(validLocation('Palotina; Marechal Cândido Rondon','PR'));
});

test('vínculo não troca CNPJ municipal por consorcial e não altera decisões diante de conflito',()=>{
  const item=document();
  for(const facts of [{cnpj_municipio:'19.526.155/0001-94',cnpj_consorcio:'19526155000194'},
    {cnpj_consorcio:'03455536000190'}, {uf:'GO'}]){
    item.editorialReview={facts};
    assert.equal(identityFor(item).cnpj,undefined);
    assert.equal(publicationBucket(item),'accepted');
  }
  delete item.editorialReview;
  item.links=[{taxId:'03455536000190'}];
  assert.ok(!identityFor(item).cnpj);
  item.metadata.accepted=false;
  assert.equal(identityFor(item),undefined);
});

test('CONSAMU mantém o identificador de dois municípios expressos, sem deduzir cidade da sede',()=>{
  const item=document('Consórcio de Saúde dos Municípios do Oeste do PR','PR','Palotina e Marechal Cândido Rondon');
  item.metadata.parties={cnpj:'17420047000107',cities:['Palotina','Marechal Cândido Rondon']};
  assert.equal(identityFor(item).cnpj,'17420047000107');
  item.metadata.parties.cities[0]='Outro';
  assert.ok(!identityFor(item).cnpj);
});

test('CIMOP não retroage pelo nome. Observação não estabelece vigência',()=>{
  const doc=document('Consórcio Intermunicipal Multifinalitário dos Municípios do Oeste Potiguar','RN','Encanto');
  doc.editorialReview={facts:{ano:2022}};
  assert.ok(!identityFor(doc).cnpj);
  doc.editorialReview.facts.ano=2026;
  assert.equal(identityFor(doc).cnpj,'15185079000140');
  assert.equal(identityFor(doc).acronym,'CIMOP');
  assert.ok(identityFor(doc).names.includes('CONSOP'));
  assert.ok(identityFor(doc).names.includes('CIMOP'));
  const change=historyRows().filter(row=>row.cnpj==='15185079000140' && row.published);
  assert.equal(change.length,2);
  assert.ok(change.every(row=>!row.validFrom && !row.validTo));
});

test('referência das lacunas é estável, revisão alterada volta à conferência cadastral',()=>{
  assert.equal(Object.keys(audit).length,150);
  for(const [id,row] of Object.entries(audit)){
    assert.ok(id in baseline);
    assert.match(row.proof,/^[a-f0-9]{64}$/);
    assert.ok(row.role);
    if(row.expected) assert.ok(validCompanyId(row.expected));
    else if(row.role!=='tributario') assert.ok(row.reason && row.check);
    const stale=identityFor({...document(),id});
    assert.equal(stale.status,'rever prova');
    assert.ok(!stale.cnpj);
  }
});

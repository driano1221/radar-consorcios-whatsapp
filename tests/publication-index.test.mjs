import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { publicationBlock, canAlert, screenWeeklyState, eligibleHighlights } from '../src/lib/publication-index.mjs';
import { compareConfirmations, evidenceFingerprint } from '../src/lib/publication-regression.mjs';
import { sameDocumentedParty, identityIndex } from '../src/lib/confirmed-metadata.mjs';
import { publicationBucket, reconcileAlert } from '../dashboard/src/triage-model.mjs';
import { newsRecord, newsCsv } from '../dashboard/src/news-view.mjs';
import { buildWeeklyReport } from '../src/lib/history.mjs';
import { itemId } from '../src/lib/dedupe.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const now = new Date('2026-12-23T21:10:00Z');
const url = 'https://exemplo.gov.br/documento';
const id = hash(url);
const date = '2026-12-23T12:00:00Z';
const rawText = 'O município publicou o contrato de rateio do consórcio público intermunicipal de saúde.';
function fixture() {
  const triage = { status:'confirmado', category:'RATEIO', evidence:rawText, bodyHash:hash(rawText),
    reason:'Contrato publicado', sourceUrl:url };
  const alert = { url, articleUrl:url, title:'Rateio', rawText, source:'Diário', publishedAt:date,
    classification:{ category:'RATEIO', score:8 }, publicationDecision:'elegivel', triage:{...triage} };
  const weekly = { ...alert, weeklyDecision:'incluir', weeklyDate:date, weeklyEvidence:{ documentId:id,evidence:rawText } };
  const record = { id, url, category:'RATEIO', metadata:{accepted:true,warnings:[],consortium:{},municipality:{},uf:{}}, baseDecision:'confirmado',
    automaticOriginalReview:triage, evidence:rawText, alertDecision:'elegivel', deliveryQueued:true };
  const index = new Map([[id,{record,verified:true,url}]]);
  return { index, record, alert, weekly };
}

test('fato e cadastro validados são necessários nos dois canais, inclusive em edição salva', () => {
  const {index,record,alert,weekly}=fixture();
  const valid=()=>[canAlert(index,alert,{seen:{}},{now}),eligibleHighlights([weekly],[weekly],index).length];
  assert.deepEqual(valid(),[true,1]);
  assert.deepEqual(eligibleHighlights([weekly],[],index),[]);
  for(const change of [{metadata:{accepted:false}}, {metadata:null}, {baseDecision:'processando'},
    {baseDecision:'descartado'}, {category:'ATUAÇÃO'}, {previewOnly:true}, {aiStatus:'rejected'}]) {
    index.get(id).record={...record,...change};
    assert.deepEqual(valid(),[false,0]);
  }
  index.get(id).record=record;
  alert.classification.category=record.category='CONTROLE';
  assert.deepEqual(valid(),[false,0]);
  assert.equal(publicationBucket(record),'accepted');
});

test('recibo, URL alternativa, texto alterado e janela bloqueiam alerta sem apagar o fato',()=>{
  const {index,alert,record,weekly}=fixture();
  const allowed=(seen={},entry=alert)=>canAlert(index,entry,{seen},{now});
  assert.ok(allowed());
  assert.ok(!allowed({[itemId(alert)]:{}}));
  assert.ok(!allowed({old:{articleUrl:url}}));
  assert.ok(!allowed({},{...alert,rawText:'outra íntegra'}));
  assert.ok(!canAlert(index,alert,{seen:{}},{now:new Date('2027-02-01')}));
  record.sentAt=date;
  assert.ok(!allowed());
  assert.equal(publicationBlock(index,weekly,'weekly'),'');
  assert.equal(newsRecord(record).whatsapp,'Enviada');
  record.automaticOriginalReview.retroactive=true;
  assert.ok(publicationBlock(index,weekly,'weekly'));
});

test('o semanal exclui cadastro incompleto, registro sem prova e versão divergente antes de compor o texto',()=>{
  const {index,record,weekly}=fixture();
  const prepared={seen:{},observations:{x:{item:weekly,firstSeenAt:date}},weeklySelectionAudit:[{id,included:true}]};
  const count=()=>buildWeeklyReport(screenWeeklyState(prepared,index),{start:new Date('2026-12-20'),end:now}).events;
  assert.equal(count(),1);
  index.get(id).verified=false;
  assert.equal(count(),0);
  index.get(id).verified=true;
  record.automaticOriginalReview.weeklyAllowed=false;
  assert.equal(count(),0);
  record.automaticOriginalReview.weeklyAllowed=true;
  record.metadata.accepted=false;
  assert.equal(count(),0);
  assert.equal(screenWeeklyState(prepared,index).weeklySelectionAudit[0].included,false);
  assert.equal(prepared.observations.x.item.weeklyDecision,'incluir');
  assert.ok(publicationBlock(index,{...weekly,url:'https://exemplo.gov.br/outro'},'weekly'));
});

test('motivo da revisão prevalece na tela e CSV, preservando decisão e recibos',()=>{
  for (const [decision,label] of [[{status:'rejeitado'},'Rejeitado na revisão de envio'],
    [{status:'revisao',publicationDecision:'data_nao_verificada'},'Data original não verificada']]) {
    const {index,record,alert}=fixture();
    reconcileAlert(record,{...decision,reason:'Motivo comprovado'});
    assert.equal(newsRecord(record).whatsapp,label);
    assert.ok(newsCsv([record]).includes('Motivo comprovado'));
    assert.equal(record.deliveryQueued,false);
    assert.equal(record.baseDecision,'confirmado');
    assert.ok(!canAlert(index,alert,{seen:{}},{now}));
  }
});

test('o detalhe de um descarte não herda a elegibilidade da coleta',()=>{
  const {record}=fixture();
  record.baseDecision='descartado';
  record.reason='Ato repetido';
  reconcileAlert(record);
  assert.equal(record.alertDecision,'descartado');
  assert.equal(record.deliveryQueued,false);
  assert.equal(newsRecord(record).whatsapp,'Não enviar');
  assert.equal(newsRecord(record).alertReason,'Ato repetido');
});

test('CIDES exige nome comprovado, UF, sigla e CNPJ compatíveis mesmo com grafia colada',()=>{
  const name='Consórcio Público Intermunicipal de Desenvolvimento Sustentável do Triângulo Mineiro e Alto Paranaíba';
  const proof=' consorcio publico intermunicipal de desenvolvimento sustentavel do triangulo mineiro e alto paranaiba cides ';
  const links=[{name,consortiumId:'a'},{status:'sigla conhecida no contexto',consortiumId:'b'}];
  const registry=identityIndex([{id:'a',nome:name,sigla:'CIDES CIDES'},
    {id:'b',nome:name.replace('Mineiro e','Mineiroe'),sigla:'CIDES'}]);
  const matches=(uf=['MG'],body=proof)=>sameDocumentedParty(links,registry,body,uf);
  assert.ok(matches());
  assert.ok(!matches(['SC']));
  assert.ok(!matches(['MG','SP']));
  assert.ok(!matches(['MG'],' cides '));
  links[1].taxId='12345678000100';
  assert.ok(!matches());
  delete links[1].taxId;
  registry.byId.get('b').cnpj='12345678000100';
  assert.ok(!matches());
});

test('troca de grafia não justifica perda de confirmação e nova revisão deixa prova',()=>{
  const {record}=fixture();
  const before={[id]:evidenceFingerprint(record)};
  assert.deepEqual(compareConfirmations([record],before),[]);
  record.metadata.accepted=false;
  record.consortium='Outra grafia';
  assert.equal(compareConfirmations([record],before)[0].justified,false);
  assert.equal(compareConfirmations([],before)[0].status,'missing');
  record.editorialReview={decision:'duplicata',reason:'Mesmo ato',evidence:'Documento original'};
  record.baseDecision='descartado';
  assert.equal(compareConfirmations([record],before)[0].justified,true);
});

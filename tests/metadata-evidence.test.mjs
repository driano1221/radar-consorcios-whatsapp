import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {refineMetadata} from '../src/lib/metadata-evidence.mjs';
import {publicationBucket} from '../dashboard/src/triage-model.mjs';

function publication() {
  return {baseDecision:'confirmado',source:'Diário Municipal AMP-PR',metadata:{
    names:[],warnings:[],accepted:false,consortium:{value:'',status:'ausente'},
    municipality:{value:'Bela Vista da Caroba',status:'a conferir'},uf:{value:'PR',status:'a conferir'}
  }};
}
const body='Contratante..: Prefeitura Municipal de Bela Vista da Caroba; Contratada...: Consórcio Intergestores Paraná Saúde; município de execução.';
function article(text) {
  return {texto:text,texto_sha256:createHash('sha256').update(text).digest('hex'),url_artigo:'https://www.diariomunicipal.com.br/amp/materia/exemplo'};
}
test('qualificação das partes e município do IBGE completam o cadastro do fato',()=>{
  const item=publication();
  refineMetadata(item,article(body));
  assert.equal(publicationBucket(item),'accepted');
  assert.equal(item.metadata.consortium.value,'Consórcio Intergestores Paraná Saúde');
  assert.equal(item.metadata.municipality.value,'Bela Vista da Caroba');
  assert.equal(item.metadata.municipality.basis,article(body).url_artigo);
});
test('hash inválido, ato diferente, bloqueio de identidade e entidade citada não validam o cadastro',()=>{
  for (const [stored,hold] of [[{...article(body),texto_sha256:'alterado'},false],
    [article('[Página 1] Outro ato. [Página 2] '+body),false],[article(body),true],
    [article('Prefeitura Municipal de Bela Vista da Caroba; entidades consultadas: Consórcio Intergestores Paraná Saúde;'),false],
    [article(body.replace('Bela Vista da Caroba;','Bela Vista da Caroba/SC;')),false]]) {
    const item=publication();
    refineMetadata(item,stored,{identityHold:hold});
    assert.equal(publicationBucket(item),'metadata-open');
    assert.equal(item.baseDecision,'confirmado');
  }
});
test('parecer humano sobre outro município e cadastro de sigla ambígua prevalecem',()=>{
  const item=publication();
  item.editorialReview={facts:{municipios:['Município A','Município B']}};
  refineMetadata(item,article(body));
  assert.equal(publicationBucket(item),'metadata-open');
  const conflict=publication();
  conflict.metadata.warnings=['Identidade conflitante'];
  refineMetadata(conflict,article(body));
  assert.deepEqual(conflict.metadata.warnings,['Identidade conflitante']);
  assert.equal(publicationBucket(conflict),'metadata-open');
});
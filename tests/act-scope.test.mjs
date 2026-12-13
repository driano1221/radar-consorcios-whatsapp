import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {applyActParties} from '../src/lib/act-parties.mjs';

const agency='Consórcio Intermunicipal Grande ABC';
const proof=agency+' realizou reunião do Grupo de Trabalho (GT) Gestão de Riscos, que reúne as Defesas Civis da região.';
const source='https://consorcioabc.sp.gov.br/noticia/123/exemplo';
const field=value=>({value,status:'a conferir'});
function outcome(evidence=proof,{url=source,text=evidence,uf='SP',city='',review,held=false,title='Notícia',hash,redact}={}) {
  const item={baseDecision:'confirmado',evidence,title,url,editorialReview:review,metadata:{names:[],warnings:[],
    accepted:false,uf:field(uf),municipality:field(city),consortium:field('')}};
  const stored={texto:text,url_artigo:url,texto_sha256:hash || createHash('sha256').update(text).digest('hex')};
  applyActParties(item,stored,{identityHold:held,redact});return item.metadata;
}
test('reunião regional tem consórcio identificado e município não aplicável',()=>{
  const meta=outcome();
  assert.equal(meta.parties.cnpj,'58151580000106');
  assert.equal(meta.municipality.status,'não aplicável');assert.equal(meta.municipality.value,'');
  for (const opts of [{city:'Santo André'},{review:{facts:{municipio:'Mauá'}}},{text:'Uma outra reunião.'},
    {hash:'antigo'},{url:'https://terceiro.example/noticia/123'},{uf:'MG'},{held:true}]) {
    assert.equal(outcome(proof,opts).accepted,false);
  }
  assert.equal(outcome('Minuta. '+proof).accepted,false);
});
test('município executor exige a cláusula que atribui a obra à prefeitura e o projeto ao consórcio',()=>{
  const sentence='A Prefeitura de Santo André inicia nesta segunda-feira as obras de um novo corredor de ônibus a partir de projeto de engenharia elaborado pelo '+agency;
  assert.deepEqual(outcome(sentence).parties.territory,{executor:'Santo André'});
  assert.equal(outcome(sentence).municipality.value,'Santo André');
  assert.equal(outcome(sentence.replace('Prefeitura de','sede em')).accepted,false);
});
test('cabeçalho e número vinculam os dois entes ao mesmo extrato no diário em PDF',()=>{
  const passage='Primeiro Termo de Aditamento ao Contrato de Rateio nº 009/2026 realizado com o Consórcio Intermunicipal de Saúde da Região Ampliada Oeste Para Gerenciamento dos Serviços de Urgência e Emergência CIS-URG OESTE';
  const options={url:'https://data.queridodiario.ok.org.br/exemplo.pdf',uf:'MG'};
  const full='EXTRATO TERMO ADITIVO Entidade: Município de Campo Belo – MG; Espécie: '+passage+'; Objeto: alteração do valor.';
  assert.equal(outcome(passage,{...options,text:full}).municipality.value,'Campo Belo');
  for (const text of [full+' Outro ato: '+full,full.replace('Espécie:','Outro ato. Espécie:'),full.replace('009/2026','008/2026')]) {
    assert.equal(outcome(passage,{...options,text}).accepted,false);
  }
});
test('programa sanitário requer serviço atribuído ao mesmo ente no art. 1º',()=>{
  const name='Consórcio Público Intermunicipal de Desenvolvimento Sustentável do Triângulo Mineiro e Alto Paranaíba';
  const title='Instrução Normativa nº 23'; const head=title+' · Programa de combate do '+name+'.';
  const article=' Art. 1º Fica aprovado o Programa de Combate à Clandestinidade do Serviço de Inspeção Municipal executado pelo '+name+' – SIM-CIDES.';
  const opts={url:'https://www.diariomunicipal.com.br/amm-mg/materia/EXEMPLO',uf:'MG',title};
  assert.equal(outcome(head,{...opts,text:head+article}).municipality.status,'não aplicável');
  assert.equal(outcome(head,{...opts,text:head+article.replace('SIM-CIDES','SIM-OUTRO')}).accepted,false);
  assert.equal(outcome(head,{...opts,title:'Instrução Normativa nº 24',text:head+article}).accepted,false);
});
test('homônimo de Catanduvas requer os CNPJs das duas partes na mesma cláusula',()=>{
  const terms='Partes contratantes: Pelo presente termo aditivo, o Consórcio Intermunicipal de Saúde do Oeste do Paraná - CISOP, consórcio público de direito privado, com inscrição no CNPJ sob n° 00.944.673/0001-08, neste ato doravante denominado CISOP; e Município de Catanduvas, inscrito no CNPJ nº 76.208.842/0001-03, denominado consorciado.';
  const options={title:'Primeiro termo aditivo ao contrato de rateio',url:'https://www.diariomunicipal.com.br/amp/materia/EXEMPLO',uf:'PR'};
  const redact=s=>s.replaceAll('person@example.org','[e-mail omitido]');
  const signed=terms+' Contato: person@example.org';
  assert.equal(outcome(signed,{...options,text:redact(signed),redact}).municipality.value,'Catanduvas');
  assert.equal(outcome(signed,{...options,text:redact(signed).replace('inscrito no CNPJ','sem CNPJ'),redact}).accepted,false);
  const meta=outcome(terms,options);
  assert.equal(meta.municipality.value,'Catanduvas');
  assert.equal(meta.parties.ibge,'4105003');
  for (const other of [terms.replace('842/0001','843/0001'),terms.replace('673/0001','674/0001'),
    terms.replace('denominado consorciado','endereço de correspondência'),terms+' '+terms]) {
    assert.equal(outcome(other,options).accepted,false);
  }
});

test('a aquisição identifica o município beneficiário e a sede pela cláusula do contratante',()=>{
  const intro='Contrato nº 43/2026 O Consórcio Intermunicipal de Saúde da Microrregião de Viçosa';
  const body=intro+' – CIS-MIV, situado à Rua Exemplo, Centro, Viçosa-MG, CEP: 36570-135, inscrito no CNPJ sob o nº 02.326.365/0001-36, denominado CONTRATANTE, torna público o ato de assinatura do contrato supracitado cujo objeto é a aquisição de câmara portátil para a Sala de Vacinação do Município de Cajuri-MG, no valor global de R$ 100.';
  const options={text:body,uf:'MG',url:'https://www.diariomunicipal.com.br/amm-mg/materia/TESTE'};
  const meta=outcome(intro,options);
  assert.deepEqual(meta.parties.territory,{beneficiario:'Cajuri',sede:'Viçosa'});
  assert.equal(meta.municipality.value,'Cajuri');
  for (const change of [
    body.replace('Cajuri-MG','Cajuri-SP'),body.replace('365/0001','366/0001'),
    body.replace('denominado CONTRATANTE','denominado CONTRATADO'),
    body.replace('para a Sala','exceto para a Sala'),body.replace('câmara portátil','câmara para o Município de Ervália e equipamento'),
    body+' '+body]) assert.equal(outcome(intro,{...options,text:change}).accepted,false);
  assert.equal(outcome(intro,{...options,review:{facts:{municipio:'Viçosa'}}}).accepted,false);
});
test('portaria atribui a execução da apuração à prefeitura que designou os servidores',()=>{
  const title='Portaria PMOB/392';
  const clause='Art. 1º Designar os servidores municipais da comissão para avaliarem se há ou não dívida pendente junto ao Consórcio Público para Desenvolvimento do Alto Paraopeba – CODAP';
  const head='Prefeitura de Ouro Branco Portaria PMOB/392, de outubro. O Prefeito Municipal de Ouro Branco, no uso de suas atribuições. ';
  const options={title,uf:'MG',url:'https://www.diariomunicipal.com.br/amm-mg/materia/TESTE',text:head+clause};
  const meta=outcome(clause,options);
  assert.deepEqual(meta.parties.territory,{executor:'Ouro Branco'});
  assert.equal(outcome(clause,{...options,title:'Portaria PMOB/393'}).accepted,false);
  assert.equal(outcome(clause,{...options,text:head.replace('Prefeitura de Ouro Branco','Prefeitura de Viçosa')+clause}).accepted,false);
});
test('a sede que recebe documentos não assume a execução nem os benefícios das bolsas',()=>{
  const evidence='Firmada em maio, a parceria prevê bolsas de graduação para estudantes de baixa renda.';
  const text='Entrega presencial na sede da entidade regional, em Santo André Pessoas interessadas nas bolsas de graduação oferecidas por meio da parceria entre o '+agency+' e a Universidade Metodista podem entregar a documentação (Rua Exemplo, Centro, Santo André). '+evidence;
  const meta=outcome(evidence,{text});
  assert.deepEqual(meta.parties.territory,{sede:'Santo André'});
  assert.equal(meta.municipality.status,'não aplicável');
  assert.equal(outcome(evidence,{text:text.replace('Centro, Santo André','Centro, Mauá')}).accepted,false);
  assert.equal(outcome(evidence,{text,city:'Santo André'}).accepted,false);
});

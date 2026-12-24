import {createHash} from 'node:crypto';
import {historyRows,validCompanyId} from './consortium-history.mjs';
import {documentaryCorrection} from './documentary-corrections.mjs';
import places from '../../config/municipios-ibge.json' with {type:'json'};
const norm=s=>String(s||'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
const units={'11':'RO','12':'AC','13':'AM','14':'RR','15':'PA','16':'AP','17':'TO','21':'MA','22':'PI','23':'CE','24':'RN','25':'PB','26':'PE','27':'AL','28':'SE','29':'BA','31':'MG','32':'ES','33':'RJ','35':'SP','41':'PR','42':'SC','43':'RS','50':'MS','51':'MT','52':'GO','53':'DF'};
const byUF=new Map();
for(const [code,name] of Object.entries(places.municipios)){
  const uf=units[code.slice(0,2)];
  if(!byUF.has(uf)) byUF.set(uf,new Map());
  byUF.get(uf).set(norm(name),name);
}
const unitsByName=new Set(Object.values(units));
const field=(value,basis)=>({value,status:'documentado',basis});
const trusted=f=>['não aplicável','documentado','revisado'].includes(f.status);
function supportedBody(item,stored){
  if(!stored?.texto || item.splitPublication || item.documentParentId || stored.pdf_sha256 ||
     /\.pdf(?:$|[?#])/i.test(stored.url_artigo||'') || !stored.url_artigo ||
     createHash('sha256').update(stored.texto).digest('hex')!==stored.texto_sha256) return '';
  // Keep subsequent acts and appendices of paginated originals out of scope.
  return norm(stored.texto.split(/\[p[áa]gina\s+2\]/i,1)[0]);
}
const stateNames={MT:'mato grosso',SC:'santa catarina',PR:'parana',MG:'minas gerais'};
function cityEvidence(meta,uf,text,reviewed){
  const cities=byUF.get(uf);
  if(!cities) return '';
  const provided=norm(meta.municipality.value).replace(/\s*[/–-]\s*[a-z]{2}$/,'');
  if(reviewed && cities.has(provided) && new RegExp('[/–-]\\s*'+uf+'$','i').test(meta.municipality.value)) return cities.get(provided);
  const found=new Set();
  const role=/(?:prefeito municipal de|prefeita municipal de|camara municipal de|prefeitura (?:do municipio|municipal) de|autoriza o municipio de|fica o municipio de|entre o municipio de|prefeito do municipio de|entre si (?:celebram|firmam) o municipio de|e o municipio de|(?:contratante|partes|concedente):\s*(?:o )?municipio de|(?<=\. )o municipio de(?= [^,]{2,55}, estado de [^,]+, pessoa juridica))\s+/g;
  for(const hit of text.matchAll(role)){
    const after=text.slice(hit.index+hit[0].length,hit.index+hit[0].length+75);
    const part=after.match(/^([a-z'’ -]+?)(?=\s*(?:[,.;:/–—]| - | estado d[eo] | e o consorcio| e a |,|$))/);
    const name=part && cities.get(part[1].trim());
    if(!name) continue;
    const end=after.slice(part[1].trimEnd().length);
    const explicit=end.match(/^\s*(?:\/|[-–])\s*([a-z]{2})\b/);
    if(explicit && unitsByName.has(explicit[1].toUpperCase()) && explicit[1].toUpperCase()!==uf) return '';
    const writtenState=end.match(/^,?\s*estado de ([a-z ]+),/);
    if(writtenState && stateNames[uf] && writtenState[1].trim()!==stateNames[uf]) return '';
    if(!explicit && !(writtenState && writtenState[1].trim()===stateNames[uf]) && [...byUF.values()].filter(state=>state.has(norm(name))).length>1 &&
       !text.includes(norm(name)+'/'+uf.toLowerCase())) continue;
    found.add(name);
  }
  return found.size===1 && (!provided || [...found].some(n=>norm(n)===provided))?[...found][0]:'';
}
const known=[
  ['Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Meio Ambiente','CIDEMA','SC'],
  ['Consórcio Intermunicipal do Agreste Alagoano','CONAGRESTE','AL'],
  ['Consórcio Público Intermunicipal de Desenvolvimento Sustentável do Triângulo Mineiro e Alto Paranaíba','CIDES','MG'],
  ['Consórcio Intermunicipal de Segurança Pública, Defesa Social, Ciência, Tecnologia, Inovação e Políticas Transversais de Pernambuco','CONSEG','PE'],
  ['Consórcio Metropolitano de Serviços do Paraná','COMESP','PR'],
  ['Consórcio Público Intermunicipal de Saúde do Triângulo Mineiro','AMVAP SAÚDE','MG'],
  ['Consórcio Intermunicipal de Desenvolvimento da Infraestrutura Rodoviária','CIDIR','SC'],
  ['Consórcio Público Intermunicipal de Gestão da AMUSEP','','PR'],
  ['Consórcio Público de Saúde da Microrregião de Icó-CE','','CE'],
  ['Consórcio Intergestores Paraná Saúde','','PR'],
  ['Consórcio Intermunicipal de Saúde de Ubá e Região','SIMSAÚDE','MG'],
  ['Consórcio Regional de Saúde Sul de Mato Grosso','CORESS','MT'],
  ['Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Ambiental do Portal do Araguaia','CIDESAPA','MT'],
  ['Consórcio Intermunicipal de Saneamento do Paraná','CISPAR','PR'],
];
export function refineMetadata(item,stored,{identityHold=false}={}){
  const m=item.metadata;
  if(!m || m.accepted || identityHold || item.baseDecision!=='confirmado') return;
  const uf=m.uf.value, original=supportedBody(item,stored);
  const reviewed=item.editorialReview?.facts || {};
  if ((reviewed.consorcios?.length || 0)>1 || (reviewed.municipios?.length || 0)>1) return;
  // The grammatical subject fixed the contribution. A headquarters address,
  // the state of the consortium or the reporter's location cannot supply it.
  if(original && !item.editorialReview && !m.warnings.length && stored.documento_id===item.id &&
    [item.articleUrl,item.url].includes(stored.url_artigo) &&
    documentaryCorrection(item.title||'',stored.texto)?.proofKind==='published_contribution'){
    const parties=/^([a-z '-]{2,65}) fixou em r\$\s*[\d.]+,\d{2} a contribuicao ao (consorcio intermunicipal [^()]{5,130}) \(([a-z0-9-]+)\) para o contrato de rateio/.exec(original);
    if(parties){
      const [,place,entity,acronym]=parties;
      const cities=[...byUF].filter(([,towns])=>towns.has(place));
      const orgs=historyRows().filter(r=>norm(r.name)===entity && norm(r.acronym)===acronym && validCompanyId(r.cnpj));
      const org=orgs[0],state=cities[0]?.[0];
      if(cities.length===1 && org && orgs.every(r=>r.cnpj===org.cnpj && r.uf===state) &&
        !m.names.some(n=>norm(n)!==entity) && (!uf||uf===state) &&
        (!m.municipality.value||norm(m.municipality.value)===place) &&
        !(item.links||[]).some(l=>l.taxId&&String(l.taxId).replace(/\D/g,'')!==org.cnpj)){
        const source=stored.url_artigo;
        m.names=[org.name];m.consortium=field(org.name,source);
        m.uf=field(state,'Município único na base do IBGE · '+source);
        m.municipality=field(cities[0][1].get(place),source);
        m.parties={role:'Município fixou a contribuição ao consórcio por decreto. Assinatura e pagamento não demonstrados.',source};
        m.accepted=true;return;
      }
    }
  }
  const lead=original.slice(0,2200);
  const excerpt=norm(item.evidence);
  const page=reviewed.pagina_pdf || reviewed.pagina;
  const snippets=(item.pdfEvidence || []).filter(s=>page && Number(s.page)===Number(page)).map(s=>norm(s.text));
  const text=[excerpt,lead,...snippets].join(' . ');
  const source=original?stored.url_artigo:item.editorialReview?.evidenceUrl || item.url;
  const institutional=[
    ['CIDVAT','Consórcio Intermunicipal de Desenvolvimento Econômico, Social Vale do Teles Pires','MT',/servico de inspecao municipal executado e coordenado pelo cidvat|aplica-se a todos os medicos-veterinarios oficiais|procedimentos administrativos.{0,160}registro de estabelecimentos|manual de gestao dos processos administrativos de fiscalizacao do servico de inspecao municipal consorciado – sim\/cidvat/],
    ['CIDESPA','Consórcio Intermunicipal de Desenvolvimento Sustentável Portal da Amazônia','MT',/aplica-se a todos os servidores.{0,90}veterinarios/],
    ['CIDES','Consórcio Público Intermunicipal de Desenvolvimento Sustentável do Triângulo Mineiro e Alto Paranaíba','MG',/manual aplica-se aos servidores do sim-cides/],
    ['CODEMA','Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Ambiental do Médio Araguaia','MT',/eleicao da diretoria do codema.{0,110}assembleia geral/],
    ['COMAGSUL','Consórcio de Municípios do Agreste e Mata Sul de Pernambuco','PE',/aplica-se aos cargos eletivos do comagsul/]
  ];
  // Regional scope needs affirmative evidence about the staff or governing body;
  // a mayor signing as president provides neither an event city nor a municipality party.
  for(const [alias,name,state,scope] of institutional){
    const near=original.indexOf(norm(name));
    const aliasNearName=near>=0 && new RegExp('\\b'+alias.toLowerCase()+'\\b').test(original.slice(Math.max(0,near-150),near+norm(name).length+160));
    const exactTaxId=alias==='CIDVAT' && original.slice(near,near+300).includes('07.996.239/0001-02');
    const documentedSource=item.source?.includes('-'+state) && uf===state;
    if(!documentedSource || near<0 || !(aliasNearName || exactTaxId) || !scope.test(original) ||
       m.municipality.value || ![reviewed.consorcio,reviewed.sigla].filter(Boolean).every(n=>[norm(name),norm(alias)].includes(norm(n)))) continue;
    if(m.warnings.some(w=>!w.endsWith(': '+alias))) continue;
    // Resolve only the acronym of this act. Keep the distinct registry records.
    if(m.warnings.length && !exactTaxId && !original.includes(norm(name)+' – '+norm(alias)) && !original.includes(norm(name)+'- '+norm(alias))) continue;
    m.warnings=[];m.names=[name];m.consortium=field(name,source);
    m.uf=field(uf,source);m.municipality={value:'',status:'não aplicável',basis:'Ato do próprio consórcio para sua diretoria ou serviço regional · '+source};
    m.accepted=true;return;
  }
  if(m.warnings.length) return;
  // A public legal name in the subject clause identifies whose plan, accounts
  // or regional service are regulated. A publisher's city is not a party.
  const regionalActs = [
    ['Consórcio Público Interfederativo de Saúde do Oeste de Santa Catarina','SC','Plano de Contratações Anual no âmbito do ', 'https://diariomunicipal.sc.gov.br/'],
    ['Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Ambiental do Araguaia','MT','Programa Permanente de Educação Sanitária do ', 'https://amm.diariomunicipal.org/'],
    ['Consórcio Intermunicipal de Desenvolvimento Sustentável Portal da Amazônia','MT','na área de abrangência do ','https://amm.diariomunicipal.org/'],
    ['Consórcio de Saúde dos Municípios do Oeste do Paraná','PR','O Presidente do ','https://www.diariomunicipal.com.br/amp/'],
    ['Consórcio Intermunicipal de Saúde da Região do Vale do Piancó','PB','contas de 2023 do ', 'https://tce.pb.gov.br/'],
  ];
  for (const [name,state,subject,origin] of regionalActs) {
    const official = original && source.startsWith(origin) ? source : item.editorialReview?.evidenceUrl;
    const passage = official===source && original ? lead : norm(item.editorialReview?.evidence);
    const allowedNames=[norm(name)];
    if (origin==='https://tce.pb.gov.br/') allowedNames.push('cisvap');
    if (m.names.some(value=>!allowedNames.includes(norm(value))) ||
        [reviewed.consorcio,reviewed.sigla].filter(Boolean).some(value=>!allowedNames.includes(norm(value)))) continue;
    if (subject==='O Presidente do ' && !/fica este consorcio autorizado abrir.{0,55}credito adicional/.test(passage)) continue;
    if (subject==='na área de abrangência do ' && !/instrucao de trabalho aplica-se a todos os servidores/.test(original)) continue;
    if (uf!==state || !official?.startsWith(origin) || !passage.includes(norm(subject+' '+name)) ||
        reviewed.municipio || m.municipality.status==='revisado' || m.consortium.status==='revisado' ||
        (trusted(m.municipality) && m.municipality.value)) continue;
    m.names=[name]; m.consortium=field(name,official); m.uf=field(state,official);
    m.municipality={value:'',status:'não aplicável',basis:'Ato do próprio consórcio, com abrangência institucional · '+official};
    m.accepted=true;return;
  }
  if (uf==='PR' && reviewed.cnpj_consorcio==='95.640.322/0001-01' &&
      norm(reviewed.consorcio).replace(/[- ]/g,'')==='ciscomcam' && /contratado:\s*cis[- ]comcam/.test(excerpt)) {
    m.names=['Consórcio Intermunicipal de Saúde da Comunidade dos Municípios da Região de Campo Mourão'];
    m.consortium=field(m.names[0],'https://diario.ciscomcam.com.br/diariooficial/materias/3362025384');
  }
  if (uf==='MT' && !m.names.length && /consorcio publico de saude vale do teles pires, pessoa juridica de direito publico, inscrito no cnpj n.{0,4}23\.019\.551\/0001-00/.test(lead) &&
      /(?:celebram o municipio|denominada consorciado)/.test(lead)) {
    m.names=['Consórcio Público de Saúde Vale do Teles Pires']; m.consortium=field(m.names[0],source);
  }
  const city=cityEvidence(m,uf,text,Boolean(reviewed.municipio));
  if(city){
    if(!trusted(m.municipality)) m.municipality=field(city,source);
    if(!trusted(m.uf)) m.uf=field(uf,source);
  }
  if(!trusted(m.consortium) && !reviewed.identidade_nao_aplicavel){
    const candidates=known.filter(([name,sigla,state])=>uf===state && text.includes(norm(name)) &&
      (!m.names.length || m.names.every(n=>[norm(name),norm(sigla)].includes(norm(n)))) &&
      (sigla || ['ao ','e a empresa ','e o ','e com o ','contratada: ','convenente: '].some(role=>text.replace(/\.+:/g,':').includes(role+norm(name)))) &&
      (!sigla || new RegExp(norm(name)+'\\s*[-–—(]\\s*'+norm(sigla)+'\\b').test(text)));
    if(candidates.length===1){m.names=[candidates[0][0]];m.consortium=field(m.names[0],source);}
  }
  // Reviewed acronym plus service and jurisdiction: the official institutional
  // record supplies the expansion, the reviewed act still supplies the event.
  if(norm(reviewed.consorcio)==='cisrun' && uf==='MG' && /\bcisrun\b/.test(excerpt) && /\bsamu\b/.test(excerpt)){
    m.names=['Consórcio Intermunicipal de Saúde da Rede de Urgência do Norte de Minas'];
    m.consortium=field(m.names[0],'https://cisrun.saude.mg.gov.br/cisrun/institucional/');
  }
  const existing=m.names.length===1?norm(m.names[0]):'';
  if(existing.startsWith('consorcio ') && !trusted(m.consortium) &&
      ['firmado entre o ','ao ','e a empresa ','contratada: ','ratifica o protocolo de intencoes do '].some(prefix=>
        [',',' – ',' - ',' ('].some(end=>text.includes(prefix+existing+end)))){
    m.consortium=field(m.names[0],source);
  }
  if(!m.municipality.value && trusted(m.uf) && trusted(m.consortium) &&
      item.editorialReview?.facts?.tipo_documento==='ata de assembleia' &&
      /aprovado por unanimidade pelos demais prefeitos dos municipios consorciados/.test(text)){
    m.municipality={value:'',status:'não aplicável',basis:'Deliberação coletiva dos municípios consorciados · '+source};
  }
  m.accepted=[m.consortium,m.uf,m.municipality].every(trusted) && !m.warnings.length;
}

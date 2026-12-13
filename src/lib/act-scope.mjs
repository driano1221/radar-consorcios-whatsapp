import history from '../../config/consortium-name-history.json' with {type:'json'};

const norm = value => String(value || '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replace(/[‘’]/g,"'").replace(/[–—]/g,'-').replace(/\s+/g,' ').trim();
const key = value => norm(value).replace(/[^a-z0-9]/g,'');
const registry = history.orgs;
const meaningfulName=s=>norm(s).replace(/\b(?:de|do|da|e)\b|[^a-z0-9 ]/g,'').replace(/\s+/g,' ').trim();

const byLegalName=new Map();
for (const [tax,org] of Object.entries(registry)) {
  const [,name,alias]=org.cnm.at(-1);
  for (const spelling of [name, name+' '+alias, org.pncp].filter(Boolean)) {
    const n=key(spelling);
    if (!byLegalName.has(n)) byLegalName.set(n,new Set());
    byLegalName.get(n).add(tax);
  }
}
function exactOrg(item,name) {
  const ids=byLegalName.get(key(name));
  if (ids?.size!==1) return;
  const tax=[...ids][0], org=registry[tax];
  if (!org.pncp || key(org.pncp)!==key(name)) return;
  return compatible(item,tax,[name]);
}
function compatible(item,cnpj,extra=[],taxInAct=false) {
  const org=registry[cnpj], [,label,abbr,uf]=org.cnm.at(-1);
  const m=item.metadata, facts=item.editorialReview?.facts || {};
  // Historical spelling "micro-região" is accepted only with the CNPJ in the act.
  const legalKey=name=>taxInAct ? key(name).replaceAll('microrregiao','microregiao') : key(name);
  if (org.change || !org.pncp || ![label, label+' '+abbr].some(name=>legalKey(name)===legalKey(org.pncp))) return;
  const allowed=new Set([label,abbr,org.pncp,...extra].filter(Boolean).map(key));
  if (m.uf.value!==uf || (facts.uf && facts.uf!==uf) ||
      (facts.cnpj_consorcio && key(facts.cnpj_consorcio)!==cnpj) ||
      [...m.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])].filter(Boolean).some(v=>!allowed.has(key(v)))) return;
  return {name:org.pncp || label,cnpj,acronym:abbr,uf};
}
function regional(item,org,role) {
  const facts=item.editorialReview?.facts || {};
  if (!org || item.metadata.municipality.value || facts.municipio || facts.municipios?.length) return;
  return {...org,city:'',regional:true,role,source:item.url};
}
function municipal(item,org,city,role,resolveCity) {
  if (!org) return;
  const place=resolveCity(city,org.uf), facts=item.editorialReview?.facts || {};
  if (!place || [item.metadata.municipality.value,facts.municipio,...(facts.municipios || [])].filter(Boolean)
      .some(v=>key(v.split('/')[0])!==key(place.city))) return;
  return {...org,...place,role,source:item.url};
}
// A municipal role must be attached to the actor and object in the same act.
function procurementPlaces(item,text,proof,resolveCity) {
  const header=/\bo (consorcio [a-z ]+) - ([a-z-]+), situado [^;]{4,160}?, ([a-z' -]+?)-([a-z]{2}), cep: [\d-]+, inscrito no cnpj sob o n[º°] ([\d./-]{18}), denominado contratante, torna publico o ato de assinatura do contrato supracitado cujo objeto e a aquisicao de /g;
  const matches=[...text.matchAll(header)];
  if (matches.length!==1) return;
  const match=matches[0], [,name,alias,seatName,seatUf,tax]=match;
  const excerptStart=text.indexOf(proof);
  if (excerptStart<0 || excerptStart>match.index || excerptStart+proof.length<match.index+2+name.length) return;
  // Only the affirmative object clause can designate a beneficiary.
  const object=text.slice(match.index+match[0].length).match(/^([^.;:]{3,280}), no valor global\b/)?.[1];
  const destination=object?.match(/^[^;]{1,170} para (?:a sala de vacinacao|a unidade de saude|a rede municipal de saude) do municipio de ([a-z' -]+?)[/-]([a-z]{2})$/);
  if (!destination || (object.match(/\bmunicipio\b/g) || []).length!==1 || /\b(?:exceto|salvo|nao|possivel|eventual|ou|mas)\b/.test(object)) return;
  const cnpj=tax.replace(/\D/g,''), record=registry[cnpj];
  if (!record) return;
  const [,cnm,acronym]=record.cnm.at(-1);
  if (key(cnm)!==key(name) || key(alias)!==key(acronym)) return;
  const org=compatible(item,cnpj,[name],true);
  if (!org || seatUf!==org.uf.toLowerCase() || destination[2]!==seatUf) return;
  const seat=resolveCity(seatName,org.uf);
  const hit=municipal(item,org,destination[1],'O consórcio contratou a aquisição para a unidade municipal de saúde indicada no objeto.',resolveCity);
  if (seat && hit) return {...hit,territory:{beneficiario:hit.city,sede:seat.city}};
}

function commissionExecutor(item,text,proof,resolveCity) {
  const header=text.match(/^prefeitura de ([a-z' -]+?) portaria ([a-z]+\/\d+),/);
  if (!header || norm(item.title).match(/\bportaria ([a-z]+\/\d+)\b/)?.[1]!==header[2] ||
      !text.includes('o prefeito municipal de '+header[1]+', no uso de suas atribuicoes')) return;
  const decision=proof.match(/^art\. 1[º°] designar (?:as servidoras|os servidores) [^.;]{5,200} para avaliarem se ha ou nao divida pendente junto ao (consorcio [a-z ]+) - ([a-z]+)\b/);
  if (!decision || !text.includes(proof)) return;
  const org=exactOrg(item,decision[1]);
  if (!org || key(org.acronym)!==key(decision[2])) return;
  const hit=municipal(item,org,header[1],'A prefeitura designou servidores para apurar uma possível dívida junto ao consórcio.',resolveCity);
  if (hit) return {...hit,territory:{executor:hit.city}};
}

// An annual statement proves the new spelling from the following year.
// Require the same tax ID and a second, explicitly qualified municipal party.
function historicalParties(item,text,resolveCity) {
  const sections=text.split('identificacao das partes ');
  if (sections.length!==2 || !text.includes('contrato de rateio') ||
      text.match(/denominado consorcio e (?:o )?municipio de /g)?.length!==1) return;
  const parts=sections[1].match(/^o (consorcio publico [a-z ]+) - cis, pessoa juridica de direito publico, inscrito no cnpj nº ([\d./-]{18}), com sede [^;]{1,450}?denominado consorcio e (?:o )?municipio de ([a-z' -]+?)(?:\/sc)?(?: com endereco [^;]{1,110})?, inscrit[ao] no cnpj sob o nº ([\d./-]*\d)/);
  if (!parts || !/^\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}$/.test(parts[4])) return;
  const tax=key(parts[2]), org=registry[tax], entry=org?.documentedName;
  const year=Number(item.publishedAt?.slice(0,4));
  if (!entry || !(year>entry.changeYear) || key(parts[1].replace('consorcio publico ','consorcio '))!==key(entry.name)) return;
  const facts=item.editorialReview?.facts || {};
  const allowed=[entry.name,entry.alias,parts[1]].map(key);
  if (item.metadata.uf.value!=='SC' || (facts.uf && facts.uf!=='SC') ||
      (facts.cnpj_consorcio && key(facts.cnpj_consorcio)!==tax) ||
      [...item.metadata.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])].some(n=>n && !allowed.includes(key(n)))) return;
  return municipal(item,{name:entry.name,acronym:entry.alias,uf:'SC',cnpj:tax,nameSource:entry.source},
    parts[3],'O aditivo de rateio qualifica a prefeitura depois do consórcio e de seu representante.',resolveCity);
}

// A protocol may predate incorporation. Corroborate the proposed name in
// an independent official act and never assign a signatory's CNPJ to it.
const protocols=[
  {name:'Consórcio Público Intermunicipal Geoparque Cariri Paraibano',acronym:'CIGCP',
    reference:'https://queimadas.pb.gov.br/storage/content/publicacoes/mensario-oficial-do-municipio/5456/arquivos/6ac65664ca896upych.pdf#page=1'},
  {name:'Consórcio Nacional para Gestão Climática e Prevenção de Desastres',acronym:'Conclima',
    reference:'https://ipora.pr.gov.br/documentos/legislacao/031108-lei-ordinaria-2041-2026-wcix0h.pdf#page=87'}
];
function protocolLaw(item,text,proof,resolveCity) {
  const mayor=text.match(/o prefeito (?:municipal|constitucional do municipio) de ([a-z ]+), estado da paraiba/);
  const facts=item.editorialReview?.facts || {};
  if (!mayor || facts.cnpj_consorcio || (facts.uf && facts.uf!=='PB') || item.metadata.uf.value!=='PB') return;
  const article=text.split(/art\. 1º\.? /);
  if (article.length!==2) return;
  const clause=article[1].split(/\bart\. 2[º°]/)[0];
  if (!clause.includes('fica ratificado, em todos os seus termos, o protocolo de intencoes firmado ') ||
      !clause.includes(proof.replace(/^art\. 1º\.? /,'').slice(0,75))) return;
  const party=clause.match(/firmado entre o municipio de ([a-z ]+?) e os municipios de /);
  if (party ? party[1]!==mayor[1] : !clause.includes('firmado por este municipio para participacao do ')) return;
  for (const org of protocols) {
    const name=norm(org.name), alias=norm(org.acronym);
    if (!article[0].includes(name) || !clause.includes('do '+name+' ('+alias+')')) continue;
    const values=[...item.metadata.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])];
    if (values.some(n=>n && ![name,alias].includes(norm(n)))) return;
    return municipal(item,{...org,uf:'PB'},mayor[1],'A lei municipal ratifica o protocolo de intenções. O nome e a sigla identificam o consórcio previsto no instrumento.',resolveCity);
  }
}

export function reviewedPdf(item,resolveCity) {
  const review=item.editorialReview, facts=review?.facts;
  if (!facts || review.evidenceUrl!==item.url || !item.pdfEvidence?.length ||
      !['confirmar_evento','corrigir_categoria'].includes(review.decision)) return;
  const page=Number(facts.pagina_pdf || facts.paginas_pdf?.[0]);
  const fragments=item.pdfEvidence.filter(part=>part.page===page).map(part=>norm(part.text));
  if (!page || !fragments.length) return;
  if (/^https:\/\/doc\.tce\.mg\.gov\.br\/Home\/ViewDiario\//.test(item.url) &&
      item.url.endsWith('#page='+page) && /^\d+$/.test(facts.processo) && norm(item.evidence).includes('processo '+facts.processo)) {
    const records=fragments.filter(s=>s.startsWith('processo nº: '+facts.processo+' ') && s.lastIndexOf('processo nº:')===0);
    if (records.length!==1) return;
    const match=records[0].match(/representada: prefeitura municipal de ([a-z ]+) responsaveis: .{1,280}?interessados: (consorcio [a-z ]+) - ([a-z]+); municipio de ([a-z ]+);/);
    if (!match || match[1]!==match[4]) return;
    const org=exactOrg(item,match[2]);
    if (org?.uf==='MG' && key(org.acronym)===match[3])
      return municipal(item,org,match[1],'O processo identifica a prefeitura representada e o consórcio interessado na mesma página.',resolveCity);
  }
  if (/^https:\/\/data\.queridodiario\.ok\.org\.br\/\d{7}\//.test(item.url) && facts.lei &&
      norm(item.evidence).includes('lei '+facts.lei) && norm(item.evidence).includes('p. '+page+',')) {
    const passages=fragments.filter(s=>s.includes('alteracao do protocolo de intencoes do consorcio '));
    if (passages.length!==1) return;
    const law=passages[0].match(/alteracao do protocolo de intencoes do (consorcio [a-z ]+) - ([a-z]+), e da outras providencias\. o prefeito municipal de ([a-z ]+), estado de mato grosso do sul,/);
    if (!law || key(facts.consorcio)!==law[2]) return;
    const org=exactOrg(item,law[1]+' '+law[2]);
    if (org?.uf!=='MS' || key(org.acronym)!==law[2]) return;
    const hit=municipal(item,org,law[3],'O prefeito figura na lei de ratificação da alteração do protocolo do consórcio.',resolveCity);
    if (hit && item.url.includes('/'+hit.ibge+'/')) return hit;
  }
}

function araguaia(item) {
  const tax='08957566000118';
  const name='Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Ambiental do Araguaia';
  const facts=item.editorialReview?.facts || {};
  const names=[...item.metadata.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])];
  if (item.metadata.uf.value!=='MT' || (facts.uf && facts.uf!=='MT') ||
      (facts.cnpj_consorcio && key(facts.cnpj_consorcio)!==tax) ||
      names.some(n=>n && ![norm(name),'cidesaa'].includes(norm(n)))) return;
  return {cnpj:tax,name,acronym:'CIDESAA',uf:'MT',reference:'https://amm.diariomunicipal.org/publicacao/1911919/'};
}

function inspectionAuthority(item,text,proof) {
  const name='Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Ambiental do Araguaia';
  const agency=norm(name);
  const prefix='o '+agency+', associacao publica de direito publico interno, inscrita no cnpj nº 08.957.566/0001-18';
  const article=text.match(/art\. 1[º°] ([^.;§]{45,600})/)?.[1];
  if (!article || !text.slice(0,650).includes(prefix) || !text.includes(proof) || item.metadata.uf.value!=='MT') return;
  const direct=article.includes('executado e coordenado pelo '+agency) || article.includes('executado ou coordenado pelo '+agency);
  if (!direct && !article.includes('supervisao tecnica realizados pela coordenacao do sim/cidesaa')) return;
  return regional(item,araguaia(item),
    'A instrução normativa identifica o consórcio pelo CNPJ e atribui o serviço de inspeção ao órgão no artigo 1º.');
}

// Independent 2026 instruments link these spellings to the contracting entity.
// Do not infer an effective date for earlier or later years.
const annualEvidence=[
  {name:'Consórcio Metropolitano de Serviços do Paraná',cnpj:'08061295000118',acronym:'COMESP',uf:'PR',
    reference:'https://dioe.pr.gov.br/portal/edicoes/download/17426#page=96'},
  {name:'Consórcio Integrado Multifinalitário do Vale do Jequitinhonha',cnpj:'22835076000170',acronym:'CIM JEQUITINHONHA',uf:'MG',
    reference:'https://cimjequitinhonha.mg.gov.br/sistema/licitacoes/208/338/ATA%20DE%20REGISTRO%20DE%20PRE%C3%87O%20001-2026.pdf#page=1'}
];
function annualContract(item,text,proof,resolveCity) {
  if (!item.publishedAt?.startsWith('2026-') || !text.includes(proof) || text.indexOf(proof)>200 || proof.length<40 ||
      /\b(?:minuta|modelo de contrato|contrato anterior|nao celebram)\b/.test(text)) return;
  const direct=text.match(/contratante: municipio de ([a-z' -]+)\/([a-z]{2}), cnpj nº [\d./-]{18}\. contratado: (consorcio [a-z ]+) - ([a-z ]+), cnpj nº ([\d./-]{18})\. objeto:/);
  const reverse=text.match(/entre si celebram o municipio d[ae] ([a-z' -]+?) e o (consorcio [a-z ]+) - ([a-z ]+), [^.;]{1,250}\. o (consorcio [a-z ]+) - ([a-z ]+), consorcio publico [^;]{1,120}inscrito no cnpj sob o nº ([\d./-]{18}),[^;]{1,350}denominado consorcio; e o municipio d[ae] ([a-z' -]+), pessoa juridica de direito publico, inscrito no cnpj\/mf sob nº [\d./-]{18}/);
  if (direct && (reverse || text.match(/contratante:/g).length!==1)) return;
  if (!direct && (!reverse || reverse[1]!==reverse[7] || reverse[2]!==reverse[4] || reverse[3]!==reverse[5])) return;
  const [,city,uf,name,alias,tax]=direct || [null,reverse[1],'pr',reverse[2],reverse[3],reverse[6]];
  const org=annualEvidence.find(o=>o.cnpj===key(tax) && norm(o.name)===name && norm(o.acronym)===alias);
  const facts=item.editorialReview?.facts || {};
  if (!org || org.uf!==uf.toUpperCase() || item.metadata.uf.value!==org.uf || (facts.uf && facts.uf!==org.uf) ||
      (facts.cnpj_consorcio && key(facts.cnpj_consorcio)!==org.cnpj) ||
      [...item.metadata.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])].some(n=>n && ![name,alias].includes(norm(n)))) return;
  return municipal(item,org,city,'O instrumento qualifica o município e identifica a outra parte pelo nome, sigla e CNPJ.',resolveCity);
}

function documentedParty(item,tax) {
  const record=registry[tax];
  const [,original,formerAlias,uf]=record.cnm.at(-1);
  const entry=record.documentedName;
  const facts=item.editorialReview?.facts || {};
  const allowed=[original,formerAlias,entry.name,entry.alias].map(key);
  if (!(Number(item.publishedAt?.slice(0,4))>entry.changeYear) || item.metadata.uf.value!==uf ||
      (facts.uf && facts.uf!==uf) || (facts.cnpj_consorcio && key(facts.cnpj_consorcio)!==tax) ||
      [...item.metadata.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])].some(n=>n && !allowed.includes(key(n)))) return;
  return {name:entry.name,acronym:entry.alias,cnpj:tax,uf,nameSource:entry.source};
}

function seridoAct(item,text,proof,resolveCity) {
  const org=documentedParty(item,'12397803000100');
  if (!org || !text.includes(proof) || !text.includes(norm(org.name))) return;
  const entry=proof.match(/^art\. 1º fica autorizado o ingresso do municipio de ([a-z' -]+)\/rn no consorcio intermunicipal de saude do serido - cis serido,/);
  if (entry && text.includes('prefeita municipal de '+entry[1]+', estado do rio grande do norte'))
    return municipal(item,org,entry[1],'A lei autoriza o ingresso do município. A homologação exige ato próprio.',resolveCity);
  if (!text.startsWith(norm(registry[org.cnpj].cnm.at(-1)[1]))) return;
  const approval=proof.match(/^decide autorizar, em carater ad referendum do colegiado de prefeitos, a adesao do municipio de ([a-z' -]+)\/rn ao consorcio intermunicipal de saude do serido \(cis-serido\)/);
  if (approval) return municipal(item,org,approval[1],'O presidente autorizou a adesão ad referendum do colegiado de prefeitos.',resolveCity);
  const president='o presidente do '+norm(org.name)+' - cis/serido, no uso de suas atribuicoes';
  if (text.includes(president) && text.includes('art. 1º abrir credito adicional suplementar no orcamento geral do cis/serido') &&
      proof.includes('abrir credito adicional suplementar no orcamento geral do cis/serido'))
    return regional(item,org,'A resolução abre crédito suplementar no orçamento do próprio consórcio.');
  if (!text.includes('termo aditivo ao contrato de rateio') || text.match(/\. objeto:/g)?.length!==1) return;
  const parties=text.match(/partes: consorcio intermunicipal de saude do serido - cis\/serido e municipio de ([a-z' -]+)\/rn\. objeto:/) ||
    text.match(/contratante: consorcio intermunicipal de saude do serido - cis\/serido, cnpj nº 12\.397\.803\/0001-00\. contratado: municipio de ([a-z' -]+)\/rn, cnpj nº [\d./-]{18}\. objeto:/);
  if (parties) return municipal(item,org,parties[1],'O aditivo de rateio identifica as duas partes sob a denominação do estatuto alterado.',resolveCity);
}

// Only the objectives and scope of this instruction identify the responsible
// service. Ignore the city in the letterhead and unfilled template fields.
function inspectionManual(item,text,proof) {
  const heading=/it - instrucao de trabalho nº 0*(\d+\/\d{4})\b/;
  const number=norm(item.title).match(heading)?.[1];
  const firstPage=text.split('[pagina 2]')[0];
  if (!number || firstPage.slice(0,180).match(heading)?.[1]!==number ||
      !firstPage.includes(proof) || !proof.includes('objetivos') ||
      firstPage.match(/it - instrucao de trabalho nº/g)?.length!==1) return;
  const objective=firstPage.match(/1\. objetivos: estabelecer ([^;]{30,850}?) 2\. abrangencia:? (.{30,245})/);
  if (!objective || !/(?:aplica-se a|destina-se aos)/.test(objective[2])) return;
  const match=objective[1].match(/(?:inspecao municipal|produtos de origem animal|educacao sanitaria|area de abrangencia) do (consorcio intermunicipal de desenvolvimento [a-z ,]+?)(?=, assegurando|, visando|\.$)/);
  // The catalog excerpt may end mid-name. Read only the continuation of
  // the same objective when the heading and its opening are in the excerpt.
  if (!match || (!proof.includes(match[1]) && !proof.includes('1. objetivos: estabelecer '+objective[1].slice(0,100)))) return;
  const agency='Consórcio Intermunicipal de Desenvolvimento Econômico, Social e Ambiental do Araguaia';
  const org=match[1]===norm(agency) ? araguaia(item) : exactOrg(item,match[1]);
  if (org?.uf!=='MT') return;
  return regional(item,org,'A instrução identifica o consórcio nos objetivos do programa e delimita a abrangência do serviço de inspeção.');
}

export function resolveActScope(item,stored,resolveCity,redact) {
  if (!stored || stored.url_artigo!==item.url) return;
  // Stored articles may already omit personal identifiers present in a reviewed excerpt.
  // Compare both using the dashboard redactor, after the caller verifies the original hash.
  const proof=norm(redact(item.evidence)), text=norm(redact(stored.texto));
  const officialABC=/^https:\/\/(?:www\.)?consorcioabc\.sp\.gov\.br\/(?:public\/)?noticia\//.test(item.url);
  const reviewedProgram=item.editorialReview?.evidenceUrl===item.url && officialABC &&
    proof.includes('segunda fase do programa abc + seguro') && norm(item.title).includes('segunda fase do abc + seguro');
  if (item.editorialReview?.evidenceUrl && item.editorialReview.evidenceUrl!==item.url) return;
  const reviewedCulture=item.editorialReview?.evidenceUrl===item.url && officialABC &&
    proof.includes('lanca programa abc + cultura') && norm(item.title).includes('programa abc + cultura');
  if (!proof || (!text.includes(proof) && !reviewedProgram && !reviewedCulture) || /\b(?:minuta|modelo de contrato|nao realizou|nao lancou|nao promoveu|nao firmou)\b/.test(proof)) return;
  const title=norm(item.title);
  if (/^https:\/\/www\.diariomunicipal\.com\.br\/amm-mg\/materia\//.test(item.url) && !stored.pdf_sha256) {
    const hit=commissionExecutor(item,text,proof,resolveCity);
    if (hit) return hit;
  }
  if (!stored.pdf_sha256 && /^https:\/\/(?:www\.diariomunicipal\.com\.br\/[a-z-]+\/materia\/|amm\.diariomunicipal\.org\/publicacao\/)/.test(item.url)) {
    const hit=procurementPlaces(item,text,proof,resolveCity);
    if (hit) return hit;
  }
  if (/^https:\/\/diariomunicipal\.sc\.gov\.br\/atos\/\d+\/?$/.test(item.url) && text.includes(proof)) {
    const hit=historicalParties(item,text,resolveCity);
    if (hit) return hit;
  }
  if (item.categoryFamily==='PROTOCOLO' && /^https:\/\/www\.diariomunicipal\.com\.br\/famup\/materia\//.test(item.url)) {
    const hit=protocolLaw(item,text,proof,resolveCity);
    if (hit) return hit;
  }
  if (/^https:\/\/www\.diariomunicipal\.com\.br\/(?:amp|amm-mg)\/materia\//.test(item.url)) {
    const contract=annualContract(item,text,proof,resolveCity);
    if (contract) return contract;
  }
  if (/^https:\/\/www\.diariomunicipal\.com\.br\/femurn\/materia\//.test(item.url)) {
    const hit=seridoAct(item,text,proof,resolveCity);
    if (hit) return hit;
  }
  if (item.categoryFamily==='PROTOCOLO' && /^https:\/\/amm\.diariomunicipal\.org\/publicacao\/\d+\/?$/.test(item.url)) {
    const party=text.match(/^extrato publicacao subscricao do protocolo de intencoes do conclima o municipio de ([a-z ]+) por meio de seu prefeito,/);
    const org=protocols.find(o=>o.acronym==='Conclima');
    const facts=item.editorialReview?.facts || {};
    const actors=[...item.metadata.names,facts.consorcio,facts.sigla,...(facts.consorcios || [])];
    if (party && proof.includes('subscreveu protocolo de intencoes com o objetivo de participar do '+norm(org.name)+' - conclima') &&
        !facts.cnpj_consorcio && (!facts.uf || facts.uf==='MT') && item.metadata.uf.value==='MT' &&
        actors.every(n=>!n || [norm(org.name),'conclima'].includes(norm(n)))) {
      return municipal(item,{...org,uf:'MT'},party[1],'O município subscreveu o protocolo de intenções do Conclima.',resolveCity);
    }
  }
  if (/^https:\/\/amm\.diariomunicipal\.org\/publicacao\/\d+\/?$/.test(item.url)) {
    const manual=inspectionManual(item,text,proof);
    if (manual) return manual;
  }
  const normNo=/instrucao normativa n[º°o.]?\s*0*(\d+)\b/;
  const number=title.match(normNo)?.[1];
  const scopedNorm=Boolean(number && text.indexOf(proof)>=0 && text.indexOf(proof)<500 &&
    text.slice(0,1000).match(normNo)?.[1]===number);
  if (/^https:\/\/amm\.diariomunicipal\.org\/publicacao\/\d+\/?$/.test(item.url) && scopedNorm) {
    const authority=inspectionAuthority(item,text,proof);
    if (authority) return authority;
    const first=text.match(/\bart\.\s*1[º°o]\s*[-.]?\s*([^;]{15,750})/);
    const issuer=text.slice(0,1700).replace(/(\d{4}-) (?=\d{2}\b)/g,'$1').match(/\bo (consorcio intermunicipal [a-z, ]+?)(?: - ([a-z]+))?, associacao publica de direito publico interno, inscrit[ao] no cnpj n[º°o. ]+([\d./-]{18})/);
    if (issuer && first) {
      const tax=issuer[3].replace(/\D/g,''), org=registry[tax];
      const label=org?.cnm.at(-1)[1];
      const operator=first[1].split(/\bart\./)[0];
      const coordinate=operator.match(/(?:executad[oa] (?:(?:e |ou )?coordenad[oa] )?pelo |coordenacao do sim\/)([a-z ]+)/);
      const short=coordinate?.[1].trim().replace(/^consorcio /,'').split(' ')[0];
      const alias=tax==='08920483000154' ? 'cidespa' : norm(org?.cnm.at(-1)[2]);
      const manual=operator.includes('servico de inspecao municipal vinculado ao consorcio') &&
        proof.includes('servico de inspecao municipal consorciado - sim/'+alias);
      if (org?.pncp && (!issuer[2] || issuer[2]===alias) && meaningfulName(label)===meaningfulName(issuer[1]) && meaningfulName(org.pncp)===meaningfulName(label) &&
          (manual || (coordinate && (coordinate[0].includes(issuer[1]) || alias===short))))
        return regional(item,compatible(item,tax,[issuer[1]]),'O consórcio é o órgão responsável pelo serviço de inspeção regulado no art. 1º.');
    }
  }
  if (/^https:\/\/www\.diariomunicipal\.com\.br\/amupe\/materia\//.test(item.url) &&
      /o consorcio intermunicipal dom mariano - condomar, no uso de suas atribuicoes legais/.test(proof) &&
      /resolve: anular o procedimento de credenciamento/.test(proof)) {
    return regional(item,exactOrg(item,'Consórcio Intermunicipal Dom Mariano'),'O consórcio anulou o seu próprio procedimento de credenciamento.');
  }
  if (/^https:\/\/www\.diariomunicipal\.com\.br\/amm-mg\/materia\//.test(item.url) && scopedNorm) {
    const article=text.match(/\bart\.\s*1[º°]\s+([^.;]{40,650})/);
    const service=article?.[1].match(/servico de inspecao municipal executado pelo (consorcio [a-z ]+) - sim-([a-z]+)\b/);
    if (service && proof.includes(norm(service[1])) && article[1].includes('programa de combate')) {
      const org=exactOrg(item,service[1]);
      if (org && norm(org.acronym)===service[2])
        return regional(item,org,'O art. 1º aprova o programa de fiscalização do serviço regional executado pelo consórcio.');
    }
  }
  // A single reviewed extract identifies its parties even in a multi-act gazette.
  // Match the entire numbered instrument to the selected excerpt and its own header.
  if (/^https:\/\/data\.queridodiario\.ok\.org\.br\//.test(item.url) && proof.length>=65 &&
      text.indexOf(proof)===text.lastIndexOf(proof)) {
    const index=text.indexOf(proof);
    const place=text.slice(Math.max(0,index-180),index).match(/extrato termo aditivo entidade: municipio de ([a-z' -]+?) - ([a-z]{2}); especie:\s*$/);
    const named=proof.match(/termo de aditamento ao contrato de rateio n[º°] [\d/]+ realizado com o (consorcio [a-z -]+)$/);
    if (place && named && text.slice(index+proof.length).startsWith('; objeto:')) {
      const org=exactOrg(item,named[1]);
      if (org?.uf===place[2].toUpperCase()) return municipal(item,org,place[1],'A prefeitura e o consórcio figuram no extrato do aditamento ao contrato de rateio.',resolveCity);
    }
  }
  if (/^https:\/\/amm\.diariomunicipal\.org\/publicacao\/\d+\/?$/.test(item.url) &&
      /(?:contrato de rateio|termo de cooperacao)/.test(norm(item.title))) {
    const signatories=[...text.matchAll(/\bo (consorcio intermunicipal [a-z ,]+?) - ([a-z]+), pessoa juridica de direito publico, inscrito no cnpj n[º°o. ]+([\d./-]{18}),[^;]{0,520}?doravante denominad[oa] ([a-z]+), e, de outro lado, o municipio de ([a-z' -]+?), pessoa juridica de direito publico interno, inscrit[oa] no cnpj/g)];
    if (signatories.length===1) {
      const [,name,abbr,tax,label,city]=signatories[0],org=exactOrg(item,name+' - '+abbr);
      if (org && org.cnpj===tax.replace(/\D/g,'') && label===abbr && norm(org.acronym)===abbr &&
          new RegExp('\\b'+city+'\\s*[-/]\\s*'+org.uf.toLowerCase()+'\\b').test(text))
        return municipal(item,org,city,'A cláusula de qualificação identifica o consórcio e a prefeitura como partes.',resolveCity);
    }
  }
  if (/^https:\/\/www\.diariomunicipal\.com\.br\/amp\/materia\//.test(item.url) && proof.includes('partes contratantes:') &&
      title.includes('aditivo ao contrato de rateio')) {
    const part=text.match(/partes contratantes: pelo presente termo aditivo, o (consorcio intermunicipal [a-z ]+) - ([a-z]+), consorcio publico de direito privado, com inscricao no cnpj sob n[°ºo. ]+([\d./-]{18}),[^;]{1,250}doravante denominado ([a-z]+); e municipio de ([a-z' -]+), inscrito no cnpj n[°ºo. ]+([\d./-]{18})/);
    if (part && part[2]===part[4] && part[5]==='catanduvas' && part[6]==='76.208.842/0001-03' &&
        text.includes('denominado consorciado') && text.indexOf(part[0])===text.lastIndexOf(part[0])) {
      const org=exactOrg(item,part[1]);
      if (org?.uf==='PR' && org.cnpj===part[3].replace(/\D/g,'') && norm(org.acronym)===part[2]) {
        const hit=municipal(item,org,part[5],'O aditivo identifica o município consorciado e o consórcio pelos respectivos CNPJs.',resolveCity);
        if (hit) return {...hit,municipalitySource:'https://www.catanduvas.pr.gov.br/pdf/diario_oficial/diario-4177.pdf#page=1'};
      }
    }
  }
  const abc='consorcio intermunicipal grande abc';
  if (officialABC) {
    if (/\b(?:se|caso) o consorcio|\b(?:hipotese|simulacao|desmentiu|negou que)\b/.test(proof)) return;
    const org=compatible(item,'58151580000106',['Consórcio ABC']);
    // The reception address is not a town receiving scholarships.
    const seat=text.match(/na sede da entidade regional, em ([a-z' -]+?) pessoas interessadas nas bolsas de graduacao/);
    if (seat && (proof.includes('parceria') || proof.includes('bolsas de graduacao')) &&
        text.includes('parceria entre o '+abc+' e a universidade metodista') &&
        /(?:^|[.!?]\s*)firmada em [a-z]+, a parceria preve\b/.test(text) &&
        text.includes('para estudantes de baixa renda') && text.includes(', centro, '+seat[1]+')')) {
      const place=org && resolveCity(seat[1],org.uf);
      const hit=regional(item,org,'O consórcio e a universidade firmaram a parceria para estudantes. A sede é o local indicado para entrega de documentos.');
      if (place && hit) return {...hit,territory:{sede:place.city}};
    }
    if ((reviewedCulture || proof.includes(abc+' lancou')) && /consorcio intermunicipal grande abc lancou,[^.;]{8,160}o programa abc \+ cultura,[^.;]{1,100}politicas culturais regionais/.test(text))
      return regional(item,org,'O consórcio lançou o programa cultural de abrangência regional em assembleia de prefeitos.');
    if (reviewedProgram && /guardas civis municipais \(gcms\) da regiao, o consorcio intermunicipal grande abc deu inicio a segunda fase do programa abc \+ seguro/.test(text))
      return regional(item,org,'O consórcio iniciou a segunda fase do programa regional para as guardas municipais.');
    if (proof.includes(abc+' lancou') && /mapeamento regional.{5,150}das sete cidades/.test(proof))
      return regional(item,org,'O consórcio lançou o levantamento cultural das sete cidades da região.');
    if (proof.includes(abc+' lancou') && /guia regional inedito para a regiao/.test(proof) && text.includes('sete cidades'))
      return regional(item,org,'O consórcio lançou um guia regional que abrange as sete cidades.');
    if (proof.includes(abc+' promoveu') && /webinario da agenda climatica grande abc/.test(proof))
      return regional(item,org,'O consórcio promoveu webinário da agenda climática regional.');
    if (proof.includes(abc+' realizou') && /\breuniao do grupo de trabalho\b/.test(proof) && /\bda regiao\b/.test(proof))
      return regional(item,org,'O consórcio realizou reunião de grupo de trabalho regional.');
    if (proof.includes(abc+' firmou') && /termo de compromisso de cooperacao institucional com instituicoes de ensino superior da regiao/.test(proof))
      return regional(item,org,'O consórcio firmou cooperação institucional com instituições de ensino superior da região.');
    if (proof.includes(abc+' avancou') && /na discussao de uma estrategia regional para ampliar a oferta/.test(proof) && norm(item.title).includes('assembleia de prefeitos'))
      return regional(item,org,'O consórcio discutiu a estratégia regional em assembleia de prefeitos.');
    const works=proof.match(/\bprefeitura de ([a-z' -]+?) inicia .{0,60}as obras .{10,220}projeto de engenharia elaborado pelo consorcio intermunicipal grande abc\b/);
    if (works) {
      const hit=municipal(item,org,works[1],'A prefeitura executa as obras do projeto de engenharia elaborado pelo consórcio.',resolveCity);
      if (hit) return {...hit,territory:{executor:hit.city}};
    }
  }
}

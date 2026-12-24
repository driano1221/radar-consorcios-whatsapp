import { createHash } from 'node:crypto';
import history from '../../config/consortium-name-history.json' with {type:'json'};
import extra from '../../config/consortium-name-sources.json' with {type:'json'};
import audit from '../../config/confirmed-identity-audit.json' with {type:'json'};
import places from '../../config/municipios-ibge.json' with {type:'json'};

const key = value => String(value || '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replace(/[^a-z0-9]+/g,' ').trim();
const digits = value => String(value || '').replace(/\D/g,'');
const state = Object.fromEntries('11RO 12AC 13AM 14RR 15PA 16AP 17TO 21MA 22PI 23CE 24RN 25PB 26PE 27AL 28SE 29BA 31MG 32ES 33RJ 35SP 41PR 42SC 43RS 50MS 51MT 52GO 53DF'
  .split(' ').map(pair=>[pair.slice(0,2),pair.slice(2)]));
const towns = new Set(Object.entries(places.municipios).map(([code,name])=>state[code.slice(0,2)]+' '+key(name)));

export function validCompanyId(id) {
  if (!/^\d{14}$/.test(id) || /^(\d)\1+$/.test(id)) return false;
  return [12,13].every(size => {
    const sum = [...id.slice(0,size)].reduce((s,v,i)=>s+Number(v)*((size-i-1)%8+2),0);
    return ((sum*10)%11)%10===Number(id[size]);
  });
}

export function historyRows() {
  const rows=[];
  for(const [cnpj,org] of Object.entries(history.orgs)) {
    for(const [observed,name,acronym,uf] of org.cnm)
      rows.push({cnpj,uf,name,acronym:acronym==='-'?'':acronym,observed,kind:'CNM',source:history.source});
    const ufs=new Set(org.cnm.map(row=>row[3]));
    const uf=ufs.size===1 ? [...ufs][0] : '';
    if(org.pncp) rows.push({cnpj,uf,name:org.pncp,observed:history.pncpChecked,kind:'PNCP',
      source:'https://pncp.gov.br/api/pncp/v1/orgaos/'+cnpj});
    const c=org.change;
    if(c) for(const side of ['before','after']) rows.push({cnpj,uf,name:c[side],acronym:c[side+'Acronym'],
      source:c.source,kind:side==='before'?'Denominação anterior':'Nova denominação',
      published:c.published,validFrom:side==='after'?c.effectiveFrom:'',validTo:side==='before'?c.effectiveUntil:''});
  }
  for(const entry of extra.records) rows.push({...entry,kind:'Variante documentada',observed:entry.observed || extra.observed});
  for (const [cnpj,name] of Object.entries(extra.pncp)) {
    const ufs=new Set(rows.filter(row=>row.cnpj===cnpj).map(row=>row.uf));
    rows.push({cnpj,name,uf:ufs.size===1?[...ufs][0]:'',kind:'PNCP',observed:extra.observed,
      source:'https://pncp.gov.br/api/pncp/v1/orgaos/'+cnpj});
  }
  return rows.sort((a,b)=>a.cnpj.localeCompare(b.cnpj) ||
    (a.observed || a.published).localeCompare(b.observed || b.published));
}

const rows=historyRows();
const byName=new Map();
const namesByCompany=new Map();
for(const row of rows) {
  if(!namesByCompany.has(row.cnpj)) namesByCompany.set(row.cnpj,new Map());
  const aliases=namesByCompany.get(row.cnpj);
  for(const value of [row.name,row.acronym]) if(value && !aliases.has(key(value))) aliases.set(key(value),value);
  const name=key(row.name);
  if(!name.startsWith('consorcio ') || name.length<25 || !row.uf || !validCompanyId(row.cnpj)) continue;
  const index=row.uf+' '+name;
  if(!byName.has(index)) byName.set(index,new Map());
  const entities=byName.get(index);
  if(!entities.has(row.cnpj)) entities.set(row.cnpj,[]);
  entities.get(row.cnpj).push(row);
}

// O município publicado pode ser parte, beneficiário ou local da atividade.
// O IBGE só confirma sua UF. Nunca completar a UF pela sede do consórcio.
export function validLocation(value,uf) {
  return Boolean(value) && value.split(';').every(town=>{
    const [name,code,...tail]=town.trim().split('/');
    return !tail.length && (!code || code.trim()===uf) && towns.has(uf+' '+key(name));
  });
}

const roles={
  instrumento:'Município e consórcio são partes do instrumento publicado.',
  rateio:'Município e consórcio são partes do rateio ou de sua alteração. O ato não comprova pagamento.',
  referencia:'O ato menciona município e consórcio em rateio. Conferir a celebração no instrumento.',
  institucional:'Ato do próprio consórcio. O alcance institucional dispensa município específico.',
  controle:'O consórcio é objeto do controle de contas. Não há um município executor.',
  tributario:'Orientação geral da CNM. Não há consórcio individual nem município específico.',
  autorizacao:'O município autoriza participação ou repasse. O consórcio é o destinatário previsto.',
  norma:'Ato municipal referente às regras ou ao contrato do consórcio.',
  protocolo:'O município trata do protocolo do consórcio. O ato isolado não comprova o ingresso.',
  subscricao:'O município subscreveu o protocolo do consórcio. Ingresso não comprovado.',
  projeto:'O município deliberou sobre um projeto relativo ao consórcio. Preservar a etapa legislativa.',
  pagamento:'O município informou pagamento ao consórcio.',
  dispensa:'O município publicou dispensa envolvendo o consórcio. Conferir eventual contrato.',
  composicao:'Os municípios integram a composição informada. A data de ingresso não foi comprovada.',
  visita:'O consórcio realizou a visita. O município indica o local visitado.',
  servico:'O consórcio viabilizou o serviço. Os municípios indicam a população atendida.',
  palestra:'O consórcio participou da atividade no município.',
  participacao:'O município aparece como consorciado e local de execução.'
};
function fingerprint(item) {
  const m=item.metadata;
  return createHash('sha256').update(JSON.stringify([item.id,m.consortium.value,m.uf.value,
    m.municipality.value,item.stage || '',(item.evidence || '').slice(0,750)])).digest('hex');
}

// A projeção é informativa. Não escreve em decisões, triagem, autorização ou recibos.
export function identityFor(item,stored) {
  const m=item.metadata;
  if(!m?.accepted) return;
  const record=audit[item.id];
  const altered=record?.bodyHash && (!stored?.texto || stored.texto_sha256!==record.bodyHash ||
    createHash('sha256').update(stored.texto).digest('hex')!==record.bodyHash);
  if(record && (altered || fingerprint(item)!==record.proof))
    return {status:'rever prova',reason:'O documento ou cadastro mudou após a conferência. Revisar o vínculo.'};
  const role=roles[record?.role] || m.parties?.role || '';
  const hold=(reason,check)=>({status:'sem prova suficiente',reason,check,role});
  if(m.consortium.status==='não aplicável' || item.editorialReview?.facts?.identidade_nao_aplicavel)
    return {status:'não aplicável',role,reason:role || 'Documento sem entidade individual.'};
  if(record?.reason) return hold(record.reason, record.check);
  if(m.parties?.taxCheck && !m.parties.cnpj)
    return {...hold(m.parties.taxCheck,m.parties.source),acronym:m.parties.acronym};
  const facts=item.editorialReview?.facts || {};
  const uf=m.uf.value;
  const name=m.consortium.value;
  const original=digits(m.parties?.cnpj);
  const declarations=[original,facts.cnpj_consorcio,facts.cnpj,...(item.links || []).map(l=>l.taxId)]
    .filter(Boolean).map(digits);
  if(m.names?.length!==1 || m.warnings?.length || !uf || facts.uf && facts.uf!==uf ||
     facts.cnpj_municipio && declarations.includes(digits(facts.cnpj_municipio)))
    return hold('Rever as partes e a UF no ato de origem.');
  const cities=m.parties?.cities;
  const explicitList=Array.isArray(cities) && cities.length>1 && cities.join(' e ')===m.municipality.value &&
    cities.every(city=>validLocation(city,uf));
  if(m.municipality.status!=='não aplicável' && !explicitList && !validLocation(m.municipality.value,uf))
    return hold('Conferir município e UF com o IBGE.');
  // Uma entidade nacional pode ter cadastro no DF e ato municipal em SP.
  // Exigir a ligação documental do ato, nunca transferir a UF da sede.
  const national=record && extra.records.find(r=>r.scope==='nacional' && r.documentId===item.id &&
    r.actUf===uf && r.bodyHash===record.bodyHash && key(r.acronym)===key(facts.sigla) && key(r.name)===key(name));
  const matches=byName.get((national?.uf || uf)+' '+key(name));
  if(!original && matches?.size!==1) return hold('Exigir razão social completa e única na UF, ou prova do CNPJ no ato.');
  const cnpj=original || matches.keys().next().value;
  if(!validCompanyId(cnpj) || national && cnpj!==national.cnpj || declarations.some(id=>id!==cnpj) || matches && !matches.has(cnpj))
    return hold('Há divergência de CNPJ. Conferir a qualificação de cada parte.');
  const sources=matches?.get(cnpj) || [];
  // Precisão anual permite distinguir anos diferentes, nunca ordenar
  // publicações dentro do mesmo ano sem mês e dia comprovados.
  const date=String(item.eventAt || item.publishedAt || facts.ano || '').slice(0,10);
  const compatible=sources.filter(s=>(!s.validFrom || date && date>=s.validFrom) &&
    (!s.validTo || date && date<=s.validTo));
  // Publicação e observação não são início de vigência. A nova denominação
  // não retroage automaticamente a um fato anterior ao documento de mudança.
  const change=history.orgs[cnpj]?.change;
  if(!original && (!compatible.length || change && key(name)===key(change.after) &&
     (!date || date<change.published) && !declarations.includes(cnpj)))
    return hold('Comprovar a denominação na data do ato.',change?.source);
  const proof=compatible.find(s=>s.documentId===item.id && !national) ||
    compatible.find(s=>s.kind==='Variante documentada' && !national) || compatible.find(s=>s.kind==='CNM') || compatible.at(-1);
  const direct=original || declarations.includes(cnpj);
  return {cnpj,role,status:original?'partes validadas':direct?'já registrado':'histórico por nome e UF',
    source:proof?.source || m.parties?.source || item.url, observed:proof?.observed || '',
    registryUf:proof?.uf || m.parties?.registryUf || '',
    names:[...(namesByCompany.get(cnpj)?.values() || [])],
    acronym:facts.sigla || m.parties?.acronym || proof?.acronym || compatible.find(s=>s.acronym)?.acronym || '',
    changeSource:change?.source, published:proof?.published || '',kind:proof?.kind || 'Instrumento'};
}

export function historyCsv() {
  const headers={cnpj:'cnpj_consorcio',name:'nome_observado',acronym:'sigla',uf:'uf_cadastral',actUf:'uf_ato',kind:'tipo',
    observed:'observado_em',published:'publicado_em',validFrom:'vigente_desde',validTo:'vigente_ate',
    source:'fonte',documentId:'documento_id',bodyHash:'sha256_texto'};
  const cell=v=>'"'+String(v || '').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';
  return '\uFEFF'+[Object.values(headers),...rows.map(row=>Object.keys(headers).map(k=>row[k]))]
    .map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}

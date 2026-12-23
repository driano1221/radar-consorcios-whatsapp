import history from '../../config/consortium-name-history.json' with {type:'json'};
import {createHash} from 'node:crypto';

// Exact documentary names. Short forms require a matching UF and their own
// occurrence in the act. A shared acronym alone is never an identity key.
const references = [
  ['Consórcio Público Interfederativo de Saúde do Oeste de Santa Catarina','CISAMOSC','SC','https://diariomunicipal.sc.gov.br/atos/9053983'],
  ['Consórcio Intermunicipal Multifinalitário dos Municípios do Oeste Potiguar','CIMOP','RN','https://www.diariomunicipal.com.br/femurn/materia/4AF79EE3'],
  ['Consórcio Intermunicipal de Educação e Ensino do Paraná','CIEDEPAR','PR','https://www.diariomunicipal.com.br/amp/materia/5CC9B5D5'],
  ['Consórcio Público Intermunicipal do Agreste Pernambucano e Fronteiras','CONIAPE','PE','https://consorcioconiape.pe.gov.br/2026/10/15/coniape-realiza-assembleia-ordinaria-e-visita-tecnica-a-nova-sede-em-construcao/'],
  ['Consórcio Intergestores Paraná Saúde','','PR','https://www.diariomunicipal.com.br/amp/materia/887657D5'],
  ['Consórcio Intermunicipal Grande ABC','Consórcio ABC','SP','https://consorcioabc.sp.gov.br/noticia/6221/grande-abc-ganha-guia-digital-inedito-que-reune-mais-de-360-atracoes-turisticas-culturais-e-de-lazer/'],
];
const key = s => String(s || '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
// Uma sigla secundária pode apontar para uma grafia com palavras coladas.
// Só dispensar esse vínculo na contagem se o ato já trouxer o nome extenso,
// uma única UF e uma única entidade correspondente no histórico de CNPJs.
export function sameDocumentedParty(links, registry, proof, ufs) {
  if (ufs.length !== 1 || links.length < 2) return false;
  const named = links.filter(l => l.name);
  if (named.length !== 1 || links.some(l => !l.name && !/^sigla conhecida no contexto/.test(l.status))) return false;
  const name = key(named[0].name);
  if (!name.startsWith('consorcio ') || name.length < 40 || !proof.includes(' '+name+' ')) return false;
  const compact = s => key(s).replaceAll(' ', '');
  const candidates = Object.entries(history.orgs).filter(([, org]) =>
    org.cnm.some(([, label]) => compact(label) === compact(name)));
  if (candidates.length !== 1) return false;
  const [tax, org] = candidates[0];
  return org.cnm.some(([, label, alias, uf]) => alias && uf === ufs[0] && key(label) === name &&
    proof.includes(' '+key(alias)+' ') && links.every(l => {
      const entity = registry.byId.get(l.consortiumId);
      if (!entity || (l.taxId && l.taxId.replace(/\D/g, '') !== tax)) return false;
      const acronym = key(entity.sigla);
      return compact(entity.nome) === compact(name) &&
        (!entity.cnpj || entity.cnpj.replace(/\D/g, '') === tax) &&
        (acronym === key(alias) || acronym === key(alias)+' '+key(alias));
    }));
}

const clean = list => [...new Set(list.map(s=>s.trim()).filter(Boolean))];
const field = (value, status, basis) => ({value,status,basis});

// Only the identified parties of a single instrument can supplement its excerpt.
export function recordedContractClause(item,stored){
  if(!stored || item.documentParentId || item.splitPublication || stored.pdf_sha256 ||
    !['RATEIO','ATUAÇÃO'].includes(item.categoryFamily) || !stored.url_artigo) return '';
  const clauses=[...stored.texto.matchAll(/(?:que\s+)?entre\s+si\s+(?:celebram|firmam)\b[^.;]{15,420}/giu)];
  if(clauses.length!==1 || !/cons[oó]rcio/i.test(clauses[0][0]) || !/munic[ií]pio/i.test(clauses[0][0])) return '';
  return clauses[0][0];
}

export function applyDocumentCheck(item,stored,check,identityHold){
  const meta=item.metadata;
  const facts=item.editorialReview?.facts || {};
  if(!check || identityHold || check.id!==item.id || item.documentParentId || item.splitPublication ||
    facts.identidade_nao_aplicavel || meta.uf.status==='não aplicável') return;
  const sameSource=stored?.url_artigo===check.url;
  const digest=sameSource && createHash('sha256').update(stored.texto).digest('hex');
  if(!sameSource || digest!==check.sha256 || stored.texto_sha256!==digest){
    meta.warnings.push('Conferência documental anterior exige revalidação da fonte.');
    meta.accepted=false;
    return;
  }
  const body=' '+key(stored.texto)+' ';
  const names=Array.isArray(facts.consorcios)?facts.consorcios:[facts.consorcio || facts.sigla];
  const cities=Array.isArray(facts.municipios)?facts.municipios:[facts.municipio];
  if(!body.includes(' '+key(check.name)+' ') || !body.includes(' '+key(check.city+' '+check.uf)+' ') ||
    names.some(n=>n && key(n)!==key(check.name)) || cities.some(n=>n && key(n)!==key(check.city)) ||
    (facts.uf && key(facts.uf)!==key(check.uf)) || meta.warnings.length){
    meta.warnings.push('Conferir divergência entre a ficha documental e a identificação atual.');
    meta.accepted=false;
    return;
  }
  meta.names=[check.name];
  meta.consortium=field(check.name,'documentado',check.url);
  meta.municipality=field(check.city,'documentado',check.url);
  meta.uf=field(check.uf,'documentado',check.url);
  meta.partySource=check.url;
  meta.accepted=true;
}

export function identityIndex(consortia) {
  const byId=new Map(consortia.map(c=>[c.id,c]));
  const byName=new Map();
  for(const c of consortia){
    const aliases=Array.isArray(c.aliases)?c.aliases:String(c.aliases||'').split(';');
    for(const value of [c.nome,c.sigla,...aliases].filter(Boolean)){
      const k=key(value);
      if(!byName.has(k)) byName.set(k,new Set());
      byName.get(k).add(c.id);
    }
  }
  const roles=[];
  for(const entity of consortia){
    const name=key(entity.nome);
    if(!name.startsWith('consorcio ') || name.split(' ').length<5 || byName.get(name)?.size!==1) continue;
    // Delimit the legal name on both sides to exclude truncated, overlapping names.
    const subject=new RegExp('(?:^| )'+name+' (?:realizou|promoveu|celebrou|aprovou|lancou|firmou|publicou|assinou|e o municipio de|e a prefeitura de)(?: |$)');
    roles.push({entity,subject});
  }
  return {byId,byName,roles};
}

export function confirmedMetadata(item,row,geo,registry,identityHold=false,contractClause='') {
  const facts=item.editorialReview?.facts || {};
  const national=geo.scope==='nacional';
  const notApplicable=Boolean(facts.identidade_nao_aplicavel);
  const reviewNames=Array.isArray(facts.consorcios)?facts.consorcios.filter(s=>typeof s==='string'):[];
  const explicit=clean(reviewNames.length?reviewNames:[facts.consorcio || facts.sigla || '']);
  const recorded=clean([item.consortium || item.consortiumAcronym || row.consorcio || row.sigla || '']);
  const links=(item.links || []).filter(link=>link.consortiumId && registry.byId.has(link.consortiumId));

  const proof=' '+key([item.originalTitle || item.title,item.evidence,contractClause].join(' '))+' ';
  const compatibleRegion=uf=>!geo.ufs.length || geo.ufs.includes(uf);
  const resolved = !identityHold && links.length === item.links?.length && sameDocumentedParty(links,registry,proof,geo.ufs);
  const linked=clean((resolved ? links.filter(l=>l.name) : links).map(link=>registry.byId.get(link.consortiumId).nome));
  const multipleNamedConsortia=!resolved && new Set((item.links || []).map(l=>l.consortiumId).filter(Boolean)).size>1;
  const matches=references.filter(([name,alias,uf])=>(compatibleRegion(uf) && proof.includes(' '+key(name)+' ')) ||
    (alias && geo.ufs.length===1 && geo.ufs[0]===uf && proof.includes(' '+key(alias)+' ')));
  const primary=explicit.length?explicit:recorded.length?recorded:linked;
  const warnings=[];
  const aliasConflict=matches.some(([,alias])=>alias && registry.byName.get(key(alias))?.size>1);
  if(aliasConflict) warnings.push('Sigla compartilhada por cadastros distintos; conferir a identificação.');
  const divergentRegion=references.some(([name,,uf])=>proof.includes(' '+key(name)+' ') && !compatibleRegion(uf));
  if(divergentRegion) warnings.push('Nome documentado em outra UF; conferir o contexto do ato.');
  const conflict=identityHold || (item.links || []).some(l=>/conflito|divergente/i.test(l.status));
  let names=primary;
  let status=(reviewNames.length || facts.consorcio)?'revisado':primary.length?'a conferir':'ausente';
  let basis=explicit.length?'revisão editorial':recorded.length?'catálogo':linked.length?'vínculo do catálogo':'';
  if(notApplicable){names=[];status='não aplicável';basis='revisão editorial';}
  else if(conflict){names=explicit;status='a conferir';basis='divergência registrada';}
  else if(!aliasConflict && !multipleNamedConsortia && matches.length===1 && (!primary.length || [...primary,...linked].every(s=>matches[0].slice(0,2).some(v=>v && key(v)===key(s))))){
    const [name,,,source]=matches[0];
    const full=key(name);
    const role=new RegExp('(?:celebram o |firmam o |e o |contratado |presidencia do )'+full+'(?: |$)|(?:^| )'+full+' (?:assinou|realizou|aprovou|promoveu|lancou|celebrou|e o municipio de)(?: |$)');
    const supported=proof.includes(' '+full+' ') && (role.test(proof) || item.url===source || explicit.some(n=>key(n)===full));
    names=[name];status=supported?'documentado':'a conferir';basis=source;
  }else if(matches.length>1 || (matches.length && primary.length)){
    warnings.push('Conferir as entidades mencionadas no mesmo documento.');
  }
  if(!notApplicable && !conflict && !explicit.length && linked.length>1) warnings.push('Verificar vínculos múltiplos e variantes do nome.');
  if(!conflict && !notApplicable){
    names=clean(names.map(value=>{
      const ids=registry.byName.get(key(value));
      if(ids?.size>1){
        warnings.push('Mesmo nome ou sigla associado a mais de um cadastro: '+value);
        return value;
      }
      // Only normalize a full name. Acronym-only candidates need documentary evidence.
      if(ids?.size===1 && value.length>20 && !explicit.length && status!=='documentado'){
        const registered=registry.byId.get([...ids][0]).nome;
        if(key(value)===key(registered)) return registered;
      }
      return value;
    }));
  }
  if(!conflict && !multipleNamedConsortia && !notApplicable && !matches.length && !warnings.length){
    const textKey=key([item.evidence,contractClause].filter(Boolean).join(' . '));
    const subjects=registry.roles.filter(({subject})=>subject.test(textKey));
    if(subjects.length===1){
      const entity=subjects[0].entity;
      const consistent=[...names,...linked].every(n=>key(n)===key(entity.nome) ||
        (key(n)===key(entity.sigla) && registry.byName.get(key(n))?.size===1));
      if(consistent){
        names=[entity.nome];
        status='documentado';
        basis=item.editorialReview?.evidenceUrl || item.automaticAlternativeReview?.sourceUrl || item.url;
      } else warnings.push('O nome do agente no ato diverge da identificação cadastrada.');
    } else if(subjects.length>1) warnings.push('O trecho atribui atos a consórcios diferentes.');
  }
  // A reviewed acronym identifies a mention, but does not by itself validate the legal name.
  if(status==='revisado' && names.some(n=>/não (?:identificad|informad)|não consta|a confirmar|a identificar/i.test(n))) status='a conferir';
  if(status==='revisado' && !names.every(n=>/\bcons[oó]rcio\b/i.test(n))) status='a conferir';
  const municipalities=clean(Array.isArray(facts.municipios)&&facts.municipios.length?facts.municipios:[facts.municipio || item.municipality || row.municipio || '']);
  const place=municipalities.join('; ');
  const reviewedPlace=Boolean(facts.municipio || facts.municipios?.length);
  const municipality=field(place,reviewedPlace?'revisado':place?'a conferir':'ausente',reviewedPlace?'revisão editorial':place?'catálogo':'');
  const uf=field(geo.ufs.join('/'),national?'não aplicável':geo.ufs.length?(geo.basis==='revisão documental'?'revisado':'a conferir'):'ausente',geo.basis);
  // Verify the municipality in its role as party, never by headquarters/address.
  const text=[item.evidence,contractClause].filter(Boolean).join('\n');
  const parties=[...text.matchAll(/(?:\be\s+o\s+|\bcontratante\s*[:–-]?\s*(?:o\s+)?|\bentre\s+(?:si\s+celebram\s+)?o\s+)munic[ií]pio\s+de\s+([\p{L}][\p{L} '\u2019-]{1,60}?)\s*\/\s*([A-Z]{2})\b/giu)]
    .map(m=>({place:m[1].trim(),uf:m[2].toUpperCase()}));
  if(place && parties.length && !parties.some(m=>key(place)===key(m.place)) && municipalities.length===1)
    warnings.push('Município cadastrado diverge da parte identificada no ato.');
  if(parties.some(m=>!geo.ufs.includes(m.uf)) && geo.ufs.length) warnings.push('UF do município no ato diverge da localização cadastrada.');
  if(parties.length && geo.ufs.length===1 && parties.every(m=>m.uf===geo.ufs[0]) && new Set(parties.map(m=>key(m.place))).size===1 && (!place || key(place)===key(parties[0].place))){
    municipality.value=place || parties[0].place;municipality.status='documentado';municipality.basis='município identificado no ato com UF';
    uf.status='documentado';
  }
  if(item.editorialReview?.facts?.uf && key(facts.uf)===key(uf.value)) uf.status='revisado';
  if(national && notApplicable && !place) Object.assign(municipality,field('','não aplicável','abrangência nacional'));
  return {names,consortium:field(names.join('; '),status,basis),uf,municipality,warnings,
    accepted:!warnings.length && [status,uf.status,municipality.status].every(s=>['revisado','documentado','não aplicável'].includes(s))};
}

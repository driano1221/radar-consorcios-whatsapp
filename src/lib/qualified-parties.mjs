import {createHash} from 'node:crypto';
import {historyRows,validCompanyId} from './consortium-history.mjs';
import {redactPublicText} from './article-text-store.mjs';
import recovered from '../../config/recovered-acts.json' with {type:'json'};
import reviews from '../../config/act-scope-reviews.json' with {type:'json'};

const hash = s => createHash('sha256').update(s).digest('hex');
const norm = s => String(s || '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replace(/[–—]/g,'-').replace(/\s+/g,' ').trim();
const digits = s => String(s).replace(/\D/g,'');
const refs = historyRows().filter(r=>r.uf && r.name && validCompanyId(r.cnpj));
const byTax = Map.groupBy(refs,r=>r.cnpj);
const taxPattern = /\bcnpj(?:\/mf)?\s*(?:sob\s+)?(?:o\s+)?(?:n[°ºo.]*)?[\s:.]*([\d./-]{16,18})/g;
const agreement = 'O título e a qualificação das partes identificam o município e o consórcio. A sede e o município do representante não são partes por esse motivo.';
const normRole = 'O consórcio edita a instrução do serviço de inspeção. O ato regula a atividade, sem comprovar fiscalização realizada.';
const sourceDomain = /^https:\/\/(?:diariomunicipal\.sc\.gov\.br\/atos\/\d+|www\.diariomunicipal\.com\.br\/[\w-]+\/materia\/[\da-f]+|amm\.diariomunicipal\.org\/publicacao\/\d+)\/?$/i;

// A matrícula está na qualificação da própria entidade. Não buscar o primeiro
// CNPJ da página nem inferir a parte a partir da prefeitura que a publicou.
function contract(text,uf,resolveCity) {
  const start=text.slice(0,2000);
  const headings=[...text.matchAll(/\bentre si celebram\b[^.]{1,270}/g)];
  if(new Set(headings.map(h=>h[0])).size>1) return;
  const heading=start.match(/\bcontrato (?:administrativo |de rateio )n[º°o. ]*\d+\s*\/\s*\d{4}/);
  if(!heading || !start.includes('contrato de rateio')) return;
  const numbers=[...text.matchAll(/\bcontrato (?:administrativo |de rateio )n[º°o. ]*(\d+\s*\/\s*\d{4})/g)];
  if(new Set(numbers.map(n=>n[1].replace(/\s/g,'').replace(/^0+(?=\d)/,''))).size!==1) return;
  const pair=[...start.matchAll(taxPattern)];
  // Alguns extratos repetem a identificação no título e no corpo.
  if(pair.length===3 && digits(pair[0][1])===digits(pair[1][1]) &&
    start.slice(pair[0].index,pair[1].index).includes('firmado entre o consorcio ')) pair.shift();
  if(pair.length!==2) return;
  const ids=pair.map(x=>digits(x[1]));
  if(!ids.every(validCompanyId) || ids[0]===ids[1] || ids.filter(id=>byTax.has(id)).length!==1) return;
  const k=byTax.has(ids[0])?0:1;
  const before=n=>start.slice(n?pair[0].index+pair[0][0].length:0,pair[n].index);
  const qualification=before(k);
  const rank=row=>!row.acronym ? 0 : qualification.includes(' - '+norm(row.acronym)) ? 2 : 1;
  const org=byTax.get(ids[k]).toSorted((a,b)=>rank(b)-rank(a)).find(row=>row.uf===uf && !row.validFrom && !row.validTo &&
    norm(row.name).startsWith('consorcio ') && qualification.includes(norm(row.name)) &&
    /^ *(?:,|[-(]|inscrit[oa]\b)/.test(qualification.slice(qualification.lastIndexOf(norm(row.name))+norm(row.name).length)) &&
    !/\b(?:municipio de|prefeitura|outra parte|empresa|representad[oa])\b/.test(qualification.slice(qualification.lastIndexOf(norm(row.name)))));
  if(!org) return;
  const tail=qualification.slice(qualification.lastIndexOf(norm(org.name))+norm(org.name).length).trim();
  if(tail.startsWith('-') && (!org.acronym || !tail.slice(1).trim().startsWith(norm(org.acronym)))) return;
  const municipality=before(1-k);
  const parties=[...municipality.matchAll(/(?:\be (?:o )?|contratante: |\bo )municipio de ([a-z' ]{2,55}?)(?:\s*[-/]\s*([a-z]{2})\b)?(?=,| com endereco| \($)/g)];
  const bound=parties.at(-1);
  if(!bound || (bound[2] && bound[2]!==uf.toLowerCase())) return;
  const place=resolveCity(bound[1],uf);
  if(!place) return;
  const city='municipio de '+norm(place.city);
  const afterFirst=start.slice(pair[0].index,pair[1].index);
  const extract=start.includes('contratante: '+city+' - '+uf.toLowerCase()+' (cnpj') &&
    afterFirst.includes('contratado: '+norm(org.name)) && start.includes('objeto:');
  if(!extract) {
    const title=start.slice(heading.index,pair[0].index).replace('consorcioe o municipio','consorcio e o municipio');
    const sign=title.match(/(?:entre si celebram|celebrado entre|firmado entre) (.*)/)?.[1];
    if(!sign) return;
    const joint=sign.includes(' e o ') && sign.includes(city) && (sign.includes(norm(org.name)) ||
      (sign.startsWith('o consorcio e o municipio de ') && org.acronym && title.includes(norm(org.acronym))));
    const joinedByTax=!sign.includes('municipio de ') && title.includes('firmado entre o '+norm(org.name)) &&
      bound[2] && afterFirst.includes('e o '+city+'/'+bound[2]);
    if(!joint && !joinedByTax) return;
    const suffix=joint ? sign.slice(sign.indexOf(city)+city.length) : '/'+bound[2];
    if(!/^(?:[.,]| e o |\/| -|-[a-z]{2}\b)/.test(suffix)) return;
    const explicit=(suffix.match(/^\s*[-/]\s*([a-z]{2})\b/) || [])[1];
    if(explicit && explicit!==uf.toLowerCase()) return;
    const state=uf.toLowerCase();
    if(!explicit && !bound[2] && !start.replace(',/','/').includes(norm(place.city)+'/'+state) && !start.includes(norm(place.city)+', '+state+', cep') &&
        !(uf==='SC' && start.includes('estado de santa catarina') && municipality.includes('contratante: '+city))) return;
    if(!k && !afterFirst.includes('municipio de '+norm(place.city))) return;
  }
  const seat=afterFirst.split(/(?:representad[oa]|doravante)/)[0];
  return {...place,cnpj:org.cnpj,name:org.name,acronym:org.acronym,nameSource:org.source,role:agreement,
    municipalId:ids[1-k],seat:k?'':seat,criterion:'qualificação bilateral'};
}

function instruction(text,uf) {
  if(!/instru[cç]ao normativa/.test(text.slice(0,500)) || !/art\.? 1[º°o]/.test(text) ||
    !text.includes('inspecao') || !/no uso d(?:e suas|as) atribuicoes/.test(text)) return;
  const section=text.split(/art\.? 1[º°o]/);
  if(section.length!==2 || !/supervisao|estabelecimentos|inspecao|verificacao|autocontrole/.test(section[1].slice(0,500))) return;
  const header=section[0], tax=[...header.matchAll(taxPattern)];
  let org;
  if(tax.length===1) {
    const taxId=digits(tax[0][1]);
    const issuer=header.slice(0,tax[0].index).trimEnd();
    org=byTax.get(taxId)?.findLast(r=>r.uf===uf && r.acronym && text.includes(norm(r.acronym)) &&
      ['o '+norm(r.name),'o consorcio '+norm(r.acronym)].some(n=>
        issuer.endsWith(n+', associacao publica de direito publico interno, inscrita no')));
  } else if(!tax.length && !header.includes('cnpj') && ![...text.matchAll(taxPattern)].length) {
    const matches=refs.filter(r=>r.uf===uf && r.acronym && norm(r.name).startsWith('consorcio ') &&
      (header.includes('presidente do '+norm(r.name)+' - '+norm(r.acronym)+', no uso de suas atribuicoes') ||
        header.includes('presidente do '+norm(r.name)+', no uso das atribuicoes conferidas pelo estatuto')) &&
      text.includes('sim') && text.includes(norm(r.acronym)));
    if(new Set(matches.map(r=>r.cnpj)).size===1) org=matches[0];
  }
  if(!org) return;
  return {cnpj:org.cnpj,name:org.name,acronym:org.acronym,uf,regional:true,role:normRole,
    nameSource:org.source,criterion:'órgão emissor e finalidade da instrução'};
}

// A lei pertence ao município que a sanciona. Os demais signatários
// mencionados em anexo não são autores da ratificação.
function ratification(item,text,uf,resolveCity) {
  if(!['PROTOCOLO','GOVERNANÇA'].includes(item.category) || item.metadata.warnings.length) return;
  const place=resolveCity(item.metadata.municipality.value,uf,{punctuation:true});
  if(!place || !(uf==='SC' && item.url.startsWith('https://diariomunicipal.sc.gov.br/atos/'))) return;
  const clean=s=>norm(s).replace(/[^a-z0-9]+/g,' ').trim();
  const clause=clean(text.slice(0,3000)).match(/^(.*?)art 1 fica ratificad[oa] (.{1,400})/);
  if(!clause || !/camara municipal .{0,28}aprovou e (?:ele |eu )?sancion[ao] a seguinte lei/.test(clause[1]) ||
     !['prefeito de ','prefeito do municipio de ','prefeito municipal de '].some(label=>
       clause[1].includes(label+clean(place.city)+' '))) return;
  const matches=refs.filter(row=>row.uf===uf && row.acronym && !row.validFrom && !row.validTo &&
    clean(row.name).startsWith('consorcio ') && clause[2].includes('do '+clean(row.name)+' '+clean(row.acronym)+' '));
  if(new Set(matches.map(r=>r.cnpj)).size!==1) return;
  const org=matches[0];
  return {...place,name:org.name,cnpj:org.cnpj,acronym:org.acronym,
    nameSource:org.source,criterion:'sanção municipal e artigo 1º',
    role:'A autoridade municipal sanciona a lei que ratifica o protocolo ou sua alteração. A ratificação isolada não comprova ingresso homologado.'};
}

export function proofKey(item) {
  return hash(JSON.stringify([item.id,item.url,item.category,item.stage,item.evidence,
    item.actPage,item.documentParentId,item.pdfEvidence,item.editorialReview?.facts]));
}

function identifiesSharedAcronym(entry,item,stored,facts) {
  if(!entry?.cnpj) return false;
  if([facts.cnpj,facts.cnpj_consorcio,...(item.links||[]).map(l=>l.taxId)].some(id=>id && digits(id)===entry.cnpj)) return true;
  const names=byTax.get(entry.cnpj) || [];
  if(!names.some(n=>n.uf===entry.uf && norm(n.name)===norm(entry.name))) return false;
  if(norm(item.evidence+' '+(stored?.texto || '')).includes(norm(entry.name))) return true;
  if(entry.qualification && entry.pdfHash && entry.pageHash &&
    norm(entry.qualification)===norm(entry.name+' – '+entry.acronym)) return true;
  const companion=recovered[entry.samePublisher];
  return Boolean(companion?.htmlHash && entry.htmlHash && companion.cnpj===entry.cnpj &&
    companion.name===entry.name && companion.pageSource===entry.nameSource &&
    new URL(item.url).origin===new URL(companion.pageSource).origin &&
    norm(item.evidence).includes(norm(entry.acronym)));
}

export function qualifiedParties(item,stored,resolveCity) {
  const m=item.metadata, facts=item.editorialReview?.facts || {};
  const recoveredAct=recovered[item.id];
  const review=reviews[item.id] || recoveredAct;
  if(recoveredAct) {
    // Dois processos podem iniciar na mesma página da mesma edição. Nunca
    // transferir uma qualificação por URL, cidade do portal ou sigla.
    if(recoveredAct.process && recoveredAct.process!==facts.processo) return;
    if(recoveredAct.regional && (facts.municipio || ['documentado','revisado'].includes(m.municipality.status))) return;
  }
  if(!item.url || !item.id || item.sourceDivergence || facts.identidade_nao_aplicavel || !item.evidence ||
    m.warnings.some(w=>!(recoveredAct?.cnpj && w.startsWith('Sigla compartilhada por cadastros distintos') &&
      identifiesSharedAcronym(recoveredAct,item,stored,facts)) &&
      !/^(Município cadastrado diverge|Verificar vínculos múltiplos|Conferir as entidades|Mesmo nome ou sigla)/.test(w))) return;
  if(stored && (stored.documento_id!==item.id || !stored.texto || hash(stored.texto)!==stored.texto_sha256 ||
    ![stored.url_artigo,stored.url_original].includes(item.url))) return;
  const uf=m.uf.value;
  let entry;
  if(review) {
    if(review.proof!==proofKey(item) || (review.bodyHash || '')!==(stored?.texto_sha256 || '') ||
      (review.cnpj && !validCompanyId(review.cnpj)) || (uf && review.uf!==uf)) return;
    const place=review.city && resolveCity(review.city,review.uf);
    if(review.city && (!place || place.ibge!==review.ibge)) return;
    entry={...review,criterion:'conferência documental do ato'};
  } else {
    if(!stored || !sourceDomain.test(item.url) || stored.url_artigo!==item.url ||
      item.documentParentId || stored.pdf_sha256 || !uf || (!item.publishedAt && !item.editorialReview)) return;
    const text=norm(stored.texto);
    if(/\b(?:minuta|nao celebram|modelo de contrato|partes hipoteticas|sem efeito|retificacao|revogacao)\b/.test(text) ||
      item.evidence.trim().length<40 || !text.includes(norm(redactPublicText(item.evidence)))) return;
    if(item.category==='RATEIO' || item.category==='ATUAÇÃO') entry=contract(text,uf,resolveCity);
    if(!entry && item.category==='ATUAÇÃO') entry=instruction(text,uf);
    if(!entry) entry=ratification(item,text,uf,resolveCity);
    if(!entry) return;
    // A divergência do município só se resolve com a qualificação bilateral.
    if(m.warnings.some(w=>w.startsWith('Município cadastrado diverge')) &&
       entry.criterion!=='qualificação bilateral') return;
    const names=byTax.get(entry.cnpj).flatMap(r=>[norm(r.name),norm(r.acronym)]).filter(Boolean);
    // A etiqueta automática “sigla conhecida” pode estar ligada a outra entidade.
    // Somente o nome completo no instrumento e o CNPJ da própria parte prevalecem.
    const spelling=n=>norm(n).replace(/, /g,' e ');
    if(m.names.some(n=>!names.includes(norm(n)) && !names.includes(spelling(n)) && !names.includes(norm(n).replace(/,/g,'')) && !(norm(n).startsWith(norm(entry.name)+' rua ') && text.includes(norm(n))) &&
      !(item.links?.some(l=>!l.name && !l.taxId && l.status?.startsWith('sigla conhecida')) &&
        !text.includes(norm(n)) && / -conder$| classificacao da decisao interessados /.test(norm(n)) &&
        !/\b(?:conder|ciedepar)\b/.test(text)))) return;
    if([facts.consorcio,facts.sigla,...(facts.consorcios || [])].filter(Boolean).some(n=>!names.includes(norm(n)))) return;
    if(entry.regional && (facts.municipio || ['revisado','documentado'].includes(m.municipality.status))) return;
  }
  const placeKey=value=>norm(value).replace(/-/g,' ');
  const city=placeKey(m.municipality.value.split('/')[0]);
  if(!entry.regional && city && city!==placeKey(entry.city) &&
    !(m.municipality.status==='a conferir' && entry.seat?.includes('sede') && entry.seat.split(/[,;/]| - /).some(s=>s.trim()===city || s.trim()==='com sede em '+city) && !facts.municipio && !item.editorialReview)) return;
  if(facts.uf && facts.uf!==entry.uf || facts.municipio && norm(facts.municipio.split('/')[0])!==norm(entry.city) ||
    [facts.cnpj_consorcio,facts.cnpj,...(item.links || []).map(l=>l.taxId)].filter(Boolean).some(v=>digits(v)!==entry.cnpj)) return;
  // Não publicar a qualificação, que pode conter dados do representante.
  const {seat,municipalId,proof,bodyHash,...fields}=entry;
  if(!review && fields.criterion==='qualificação bilateral' && city && city!==placeKey(fields.city)) {
    fields.territory={sede:m.municipality.value};
    fields.role+=' A sede em '+m.municipality.value+' explica a divergência do catálogo.';
  }
  return {...fields,source:fields.pageSource || item.url};
}

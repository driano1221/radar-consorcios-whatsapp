import { qualifiedParties } from './qualified-parties.mjs';
import { verifiedRateio } from './reviewed-rateios.mjs';
import {resolveActScope,reviewedPdf} from './act-scope.mjs';
import {createHash} from 'node:crypto';
import places from '../../config/municipios-ibge.json' with {type:'json'};
import history from '../../config/consortium-name-history.json' with {type:'json'};
import reviews from '../../config/confirmed-party-reviews.json' with {type:'json'};

const sha = s => createHash('sha256').update(s).digest('hex');
const norm = s => String(s || '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replace(/[‘’]/g,"'").replace(/[–—]/g,'-').replace(/\s+/g,' ').trim();
const compact = s => norm(s).replace(/[^a-z0-9]/g,'');
const checked = new Map(reviews.map(r => [r.id,r]));
const stateCodes = '11:RO 12:AC 13:AM 14:RR 15:PA 16:AP 17:TO 21:MA 22:PI 23:CE 24:RN 25:PB 26:PE 27:AL 28:SE 29:BA 31:MG 32:ES 33:RJ 35:SP 41:PR 42:SC 43:RS 50:MS 51:MT 52:GO 53:DF';
const states = Object.fromEntries(stateCodes.split(' ').map(pair => pair.split(':')));
const cities = new Map();
for (const [ibge,city] of Object.entries(places.municipios)) {
  const key = norm(city);
  if (!cities.has(key)) cities.set(key,[]);
  cities.get(key).push({city,ibge,uf:states[ibge.slice(0,2)]});
}
const names = new Map();
function indexName(name,entry) {
  const key = norm(name);
  if (key.length < 22 || !key.startsWith('consorcio ')) return;
  if (!names.has(key)) names.set(key,new Map());
  names.get(key).set(entry.cnpj,entry);
}
for (const [cnpj,org] of Object.entries(history.orgs)) {
  const [,label,acronym,uf] = org.cnm.at(-1);
  const common = {cnpj,uf,acronym,name:org.pncp || label};
  const aliases = [label, label.replace(/\s*[-–]\s*[^-–]+$/, '').trim()];
  // A suffix can only be removed when it really is the registered acronym.
  if (!acronym || compact(label)!==compact(aliases[1]+acronym)) aliases.pop();
  const concordant = org.pncp && aliases.some(n => [n,n+acronym,acronym+n].some(v=>compact(v)===compact(org.pncp)));
  for (const n of aliases) indexName(n,{...common,usable:Boolean(concordant)});
  if (org.change) {
    const c = org.change;
    for (const [name,abbr] of [[c.before,c.beforeAcronym],[c.after,c.afterAcronym]]) {
      indexName(name,{...common,name,acronym:abbr,change:c,usable:true});
    }
  }
}
const cityTerm = String.raw`(?:prefeitura municipal|municipio)\s+(?:(?:de|da|do)\s+)?`;
const pairs = [
  ['contratante','contratado',String.raw`contratante\s*[.: -]+(?:o |a )?`+cityTerm,String.raw`\s+contratad[oa]\s*[.: -]+(?:o |a )?`],
  ['consorciado','consórcio',String.raw`consorciad[oa]\s*[.: -]+(?:o |a )?`+cityTerm,String.raw`\s+consorcio\s*[.: -]+`],
  ['parte municipal','parte consorcial',String.raw`(?:entre si (?:celebram|firmam)|partes\s*:|firmado entre|celebrado entre)\s*(?:o |a )?`+cityTerm,String.raw`\s+e\s+(?:o |a )?`],
  ['município autorizado','consórcio mencionado',String.raw`(?:autoriza o ingresso do|fica autorizado o ingresso do)\s+`+cityTerm,String.raw`\s+no\s+`],
].map(([cityRole,entityRole,start,end])=>({cityRole,entityRole,
  regex:new RegExp('\\b'+start+"([a-z' -]{2,60}?)(?:\\s*[/,-]\\s*([a-z]{2})\\b)?\\s*[,;]?"+end+'(?=(consorcio .{8,210}))','g')}));
// In the opposite direction require the consortium's own CNPJ before the town.
// The intervening qualification may name a representative, never another instrument.
const orgWithTax = String.raw`(consorcio [^;:.]{8,175}?,?\s*cnpj\s*(?:n[º°o.]*)?\s*[:.]?\s*\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2})`;
const reversePairs = [
  ['consorciado','consórcio',String.raw`\b`+orgWithTax+String.raw`\.\s*consorciado:\s*`],
  ['parte municipal','parte consorcial',String.raw`\bpartes:\s*`+orgWithTax+String.raw`(?:,\s*representad[oa] por seu presidente[^;:.]{1,90})?;?\s+e\s+(?:o )?`],
  ['contratado','contratante',String.raw`\bcontratante:\s*`+orgWithTax+String.raw`\.\s*contratad[oa]:\s*`],
].map(([cityRole,entityRole,start])=>({cityRole,entityRole,reverse:true,
  regex:new RegExp(start+cityTerm+"([a-z' -]{2,60}?)\\s*/\\s*([a-z]{2})\\b",'g')}));
function actor(after,date) {
  const result = new Map();
  for (const [name,entries] of names) {
    if (!after.startsWith(name) || !/^(?:$|[\s,.;:(-])/.test(after.slice(name.length))) continue;
    const rest=after.slice(name.length);
    // An unmatched qualifier is a different legal name.
    if (!/^(?:$|\s*[,.;:(-]|\s+(?:cnpj|inscrit[oa]|com vistas|para|pessoa juridica|objet[oa]|e o municipio)\b)/.test(rest)) continue;
    const tax=rest.match(/^[^;]{0,110}?\bcnpj(?:\/mf)?\s*(?:n[º°o.]*)?[\s:.]*(\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})/);
    const org = tax ? entries.get(tax[1].replace(/\D/g,'')) : entries.size===1 ? [...entries.values()][0] : null;
    if (!org?.usable) return;
    // A change of name is evidence of continuity, not an inferred effective date.
    if (org.change && (!tax || !date || (norm(org.change.after)===name && date < org.change.published))) return;
    result.set(org.cnpj,org);
  }
  if (result.size===1) return [...result.values()][0];
}
// A homonymous city must be qualified by UF in the same municipality's legal
// identification, with its own tax ID before the address (not the consortium's seat).
const ufNames = 'acre|alagoas|amapa|amazonas|bahia|ceara|distrito federal|espirito santo|goias|maranhao|mato grosso|mato grosso do sul|minas gerais|para|paraiba|parana|pernambuco|piaui|rio de janeiro|rio grande do norte|rio grande do sul|rondonia|roraima|santa catarina|sao paulo|sergipe|tocantins'.split('|');
const ufSiglas = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');
function qualifiedCity(list,cityName,text) {
  if (list.length===1) return list[0];
  const identified = list.filter(({uf})=>{
    const state = ufNames[ufSiglas.indexOf(uf)];
    const prefix = cityTerm+norm(cityName)+String.raw`\s*,?\s*(?:pessoa juridica[^;]{0,65}?)?\s*(?:devidamente\s+)?inscrit[oa]\s+no\s+cnpj[^;]{0,42}?\d{4}-\d{2},?\s+com sede\s[^;]{0,150}?nesta cidade de\s+`;
    return new RegExp(prefix+norm(cityName)+'\\s*[-/]\\s*(?:'+uf.toLowerCase()+'|'+state+')\\b').test(text);
  });
  return identified.length===1 ? identified[0] : null;
}
function assign(item,entry) {
  const m=item.metadata, field=value=>({value,status:'documentado',basis:entry.source});
  m.names=[entry.name]; m.consortium=field(entry.name); m.municipality=field(entry.city); m.uf=field(entry.uf);
  if (entry.regional) m.municipality={value:'',status:'não aplicável',basis:entry.role+' · '+entry.source};
  m.partySource=entry.source; m.parties=entry; m.accepted=true;
}
export function applyActParties(item,stored,{identityHold=false,redact=value=>value}={}) {
  const m=item.metadata;
  if (!m || m.accepted || identityHold || item.baseDecision!=='confirmado' ||
      item.splitPublication || item.editorialReview?.facts?.identidade_nao_aplicavel) return;
  const facts=item.editorialReview?.facts || {};
  if (facts.consorcios?.length>1 || facts.municipios?.length>1 || (item.links||[]).some(l=>/conflito|divergente/i.test(l.status))) return;
  const resolveCity=(city,uf,{punctuation=false}={})=>{
    const exact=cities.get(norm(city))?.find(place=>place.uf===uf);
    if(exact || !punctuation) return exact;
    const alternatives=[...cities.entries()].filter(([name])=>name.replace(/-/g,' ')===norm(city))
      .flatMap(([,list])=>list).filter(place=>place.uf===uf);
    if(alternatives.length===1) return alternatives[0];
  };
  // Preservar a decisão já alcançada pelos leitores anteriores, inclusive
  // grafia, território e prova. Só tentar outra leitura se o cadastro ficou aberto.
  if (!m.warnings.length) existingParties(item,stored,resolveCity,redact);
  if (m.accepted || checked.has(item.id)) return;
  const qualified=qualifiedParties(item,stored,resolveCity);
  if (qualified) {
    m.warnings=[];
    assign(item,qualified);
  }
}

function existingParties(item,stored,resolveCity,redact) {
  const m=item.metadata;
  const facts=item.editorialReview?.facts || {};
  const verified=checked.get(item.id);
  const validText=stored?.texto && sha(stored.texto)===stored.texto_sha256;
  if (stored?.texto && !validText) return;
  if (!verified && !item.documentParentId && item.categoryFamily === 'RATEIO' && !item.editorialReview &&
      validText && stored.url_artigo === item.url && !m.names.length) {
    const rateio = verifiedRateio(item.url, stored.texto);
    if (rateio && (!m.uf.value || m.uf.value === rateio.uf)) {
      assign(item, rateio);
      item.municipality = rateio.city;
      item.uf = rateio.uf;
      return;
    }
  }
  if (verified) {
    if (item.documentParentId) return;
    const fingerprint=sha(JSON.stringify(redact([item.url,item.evidence,item.editorialReview,item.originalTitle,item.categoryFamily])));
    if (verified.proofHash!==fingerprint || verified.url!==item.url ||
        (verified.textHash && (!validText || verified.textHash!==stored.texto_sha256 || verified.textUrl!==stored.url_artigo)) ||
        (verified.page && (Number(facts.pagina_pdf)!==verified.page || (stored?.pdf_sha256 && stored.pdf_sha256!==verified.pdfHash)))) return;
    assign(item,verified); return;
  }
  // A split act can use its own reviewed process and page, never the whole parent's text.
  const pdf=reviewedPdf(item,resolveCity);
  if (pdf) { assign(item,pdf); return; }
  if (item.documentParentId) return;
  const scope=resolveActScope(item,validText ? stored : null,resolveCity,redact);
  if (scope) { assign(item,scope); return; }
  const passages=[item.evidence || ''];
  // Accept only one official publication; whole editions cannot supply a second party.
  const url=item.url || '';
  if (validText && stored.url_artigo===url && !stored.pdf_sha256 && stored.texto.length<=12000 &&
      /^https:\/\/(?:www\.diariomunicipal\.com\.br\/[^/]+\/materia\/|amm\.diariomunicipal\.org\/publicacao\/|diariomunicipal\.sc\.gov\.br\/atos\/)/.test(url))
    passages.push(stored.texto.split(/\[p[áa]gina 2\]/i)[0].slice(0,5500));
  const hits=new Map();
  for (const passage of passages) {
    let text=norm(passage);
    // A repeated label is harmless only when the signature confirms the same city and UF.
    const repeated=text.match(/; e municipio municipio de ([a-z' -]+\/rn), cnpj nº [\d./-]{18},/);
    if (repeated && text.includes('signatarios:') && text.endsWith('prefeito(a) municipal de '+repeated[1]+'.'))
      text=text.replace('; e municipio municipio de ','; e municipio de ');
    if (/\b(?:minuta|modelo de contrato|partes hipoteticas|nao celebram|instrumento anterior|contrato anterior|convenio anterior)\b/.test(text)) return;
    for (const {regex,cityRole,entityRole,reverse} of [...pairs,...reversePairs]) {
      for (const match of text.matchAll(regex)) {
        const [,cityName,state,entity]=reverse ? [null,match[2],match[3],match[1]] : match;
        const org=actor(entity,String(item.publishedAt || '').slice(0,10));
        if (!org) return;
        const list=cities.get(norm(cityName)) || [];
        const region=state?.toUpperCase();
        const place=region ? list.find(x=>x.uf===region) : qualifiedCity(list,cityName,text);
        if (!place && !region && list.length>1) continue;
        if (!place || (m.uf.value && m.uf.value!==place.uf) || place.uf!==org.uf ||
            (m.municipality.value && norm(m.municipality.value.split('/')[0])!==norm(place.city)) ||
            (facts.cnpj_consorcio && String(facts.cnpj_consorcio).replace(/\D/g,'')!==org.cnpj) ||
            [...(m.names || []),facts.consorcio,facts.sigla,...(facts.consorcios || [])].filter(Boolean).some(n=>
              ![org.name,org.acronym,...history.orgs[org.cnpj].cnm.at(-1).slice(1,3)].some(v=>compact(v)===compact(n)))) return;
        const source=passage===item.evidence ? item.editorialReview?.evidenceUrl || url : url;
        hits.set(place.ibge+'/'+org.cnpj,{...place,cnpj:org.cnpj,name:org.name,acronym:org.acronym,source,cityRole,entityRole,
          ...(org.change?{nameSource:org.change.source}:{})});
      }
    }
  }
  if (hits.size===1) assign(item,[...hits.values()][0]);
}

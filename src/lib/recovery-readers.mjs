import {load} from 'cheerio';
import {normalizeWhitespace} from './text.mjs';
import {compareAlternative,bodyQuantityConflict} from './alternative-match.mjs';
import {createHash} from 'node:crypto';

const paymentPath=/^\/novo\/([A-Za-z0-9_-]+)\/despesas\/pagamento\/(\d{4})\/(\d+)\/(\d+)\/(\d+)\/?$/;
export function paymentRoute(url) {
  try {
    const u=new URL(url);
    return u.protocol==='https:' && /\.(?:leg|gov)\.br$/.test(u.hostname) && u.pathname.match(paymentPath);
  } catch { return null; }
}

// The public Inertia payload is the page's own data. Never store its session,
// navigation, financial account details or unrelated payment records.
export function readPayment(html,url) {
  const route=paymentRoute(url);
  if(!route)return null;
  try {
    const page=JSON.parse(load(html)('#app[data-page]').attr('data-page'));
    const p=page.props;
    if(page.component!=='Despesa/Pagamentos/Show'||page.url!==route[0]||
       p.route_data?.path!==route[0]||p.entidadeRota!==route[1]||
       !Array.isArray(p.pagamento)||p.pagamento.length!==1)return null;
    const r=p.pagamento[0];
    if(String(r.ANO)!==route[2]||String(r.PKEMP)!==route[3]||
       String(r.PKEMP_PAGAMENTO)!==route[3]||String(r.NUMSUB)!==route[4]||
       !/^\d{4}-\d\d-\d\d$/.test(r.DTPAG)||new Date(r.DTPAG).toISOString().slice(0,10)!==r.DTPAG||
       !/\bcons[oó]rcio\b/i.test(r.NOME)||!r.CATEC||!r.OBJETO_PAGAMENTO)return null;
    const text=['Detalhes do pagamento', 'Data do pagamento: '+r.DTPAG,
      'Exercício: '+r.ANO,'Empenho: '+r.NEMPG,'Subempenho: '+r.NUMSUB,
      'Credor: '+r.NOME,'Categoria: '+r.CATEC,'Objeto do pagamento: '+r.OBJETO_PAGAMENTO];
    return normalizeWhitespace(text.join(' | '));
  }catch{return null;}
}

// Only a complete, explicitly identified article embedded by the publisher.
// Do not evaluate third-party scripts or treat a search excerpt as the body.
export function embeddedArticle(html,url,title) {
  const $=load(html),matches=[];
  for(const el of $('script[type="application/ld+json"]').toArray()) {
    try{
      const data=JSON.parse($(el).text());
      for(const a of [data].flat().flatMap(obj=>obj?.['@graph']||[obj])){
        if(!['NewsArticle','Article'].includes(a?.['@type'])||typeof a.articleBody!=='string')continue;
        const key=a.url || a.mainEntityOfPage?.['@id'] || a.mainEntityOfPage;
        if(typeof key!=='string'||new URL(key,url).href!==url)continue;
        const match=compareAlternative({title},{title:a.headline});
        const text=normalizeWhitespace(a.articleBody);
        if(!match.eligible||bodyQuantityConflict(title,text)||text.length<500||
          /(?:\.\.\.|…|leia mais|continue lendo)\s*$/i.test(text)||a.isAccessibleForFree===false)continue;
        matches.push(text);
      }
    }catch { /* malformed publisher metadata */ }
  }
  return matches.length===1?matches[0]:null;
}

// An independently published account is a lead and never the original.
// A stored copy can replace a network read only at the identical publisher URL.
export function archiveOptions(row,records,byId){
  const url=row.article_resolved_url||row.article_url||row.url;
  const leads=[],copies=new Map();
  if(!/^https:\/\//.test(url)||url.startsWith('https://news.google.com/'))return {leads};
  for(const [id,body] of byId){
    if(id===row.id||id!==body.documento_id||!body.leitor||!body.url_artigo||
      !body.texto||body.texto.length<100||!Number.isFinite(Date.parse(body.recuperado_em)))continue;
    const other=records.get(id);
    if(!other||other.documento_pai_id||other.url!==body.url_original)continue;
    const same=body.url_artigo===url;
    // Index dates narrow the lead search only. They never establish equivalence.
    const a=row.data_noticia_original||row.data_publicacao,b=other.data_noticia_original||other.data_publicacao;
    if(!Number.isFinite(Date.parse(a))||!Number.isFinite(Date.parse(b))||
        Math.abs(Date.parse(a)-Date.parse(b))>7*86400000)continue;
    const match=compareAlternative(row,other);
    if(!match.eligible||same&&!match.dateVerified||bodyQuantityConflict(row.titulo,body.texto)||
      createHash('sha256').update(body.texto).digest('hex')!==body.texto_sha256||
      other.article_text_sha256 && other.article_text_sha256!==body.texto_sha256)continue;
    if(same)copies.set(body.texto_sha256,body);
    else if(body.texto.length>=500 && /^https:\/\//.test(body.url_artigo))leads.push(id);
  }
  const copy=copies.size===1?[...copies.values()][0]:null;
  return {copy,leads:leads.sort().slice(0,3)};
}

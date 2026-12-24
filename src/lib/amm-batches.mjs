import {createHash} from 'node:crypto';
import {ammPageUrls,parseAmmSvg} from './amm-pages.mjs';
import {redactPublicText} from './article-text-store.mjs';
import {readHtmlResponse} from './article-enrichment.mjs';

// Conservative policy for the additional large-document route. A restriction
// on the public CDN is not evidence about a particular page's contents.
export function cdnPermission(){
  let checked;
  return async fetchImpl=>{
    checked ||= (async()=>{
      const res=await fetchImpl('https://cdn-amm.diariomunicipal.org/robots.txt',
        {redirect:'error',signal:AbortSignal.timeout(6000)});
      if(res.status===404)return true;
      if(!res.ok)throw Object.assign(new Error('AMM-MT: acesso ao CDN indisponível'),{httpStatus:res.status});
      const rules=await readHtmlResponse(res,256000);
      if(/<html/i.test(rules))return false;
      // Consider only restrictions that can reach the publication directory.
      // Stop on ambiguous wildcards rather than assuming permission.
      return !rules.split(/\r?\n/).some(line=>{
        const path=line.match(/^\s*Disallow:\s*([^\s#]+)/i)?.[1];
        if(!path)return false;
        const prefix=path.split('*')[0].replace(/\$$/,'');
        return '/publicacoes-pdf/'.startsWith(prefix)||prefix.startsWith('/publicacoes-pdf/');
      });
    })();
    if(!await checked)throw new Error('AMM-MT: regras de acesso a conferir');
  };
}
const hash=s=>createHash('sha256').update(s).digest('hex');
const digest=({id,manifest,pages})=>hash(JSON.stringify([id,manifest,pages]));
// A batch is never an article. Resume only the same ordered set of page URLs.
// Keep only redacted text, no raw HTML, download credentials or rendered images.
export async function readAmmBatch(html,item,{cache,fetchImpl,deadline,limit=20,checkAccess}){
  const urls=ammPageUrls(html,item.url,180);
  if(urls.length<=60)return null;
  const id=item.catalogId;
  if(!/^[a-f0-9]{64}$/.test(id))throw new Error('AMM-MT: ID inválido');
  if(checkAccess)await checkAccess(fetchImpl);
  const manifest=hash(JSON.stringify(urls));
  let batch=cache[id];
  if(batch && (batch.id!==id||batch.manifest!==manifest||!Array.isArray(batch.pages)||
     batch.pages.length>=urls.length||batch.digest!==digest(batch))){
    delete cache[id];
    throw new Error('AMM-MT: sequência ou integridade divergente');
  }
  batch ||= {id,manifest,pages:[],total:urls.length};
  const start=batch.pages.length;
  for(let i=start;i<Math.min(start+limit,urls.length);i++){
    if(Date.now()>=deadline)break;
    if(i>start)await new Promise(resolve=>setTimeout(resolve,250));
    const res=await fetchImpl(urls[i],{redirect:'error',signal:AbortSignal.timeout(7000)});
    if(!res.ok)throw Object.assign(new Error('AMM-MT: HTTP '+res.status),{httpStatus:res.status});
    const svg=await readHtmlResponse(res,3_000_000);
    const text=redactPublicText(parseAmmSvg(svg));
    if(text.length>24000)throw new Error('AMM-MT: página excede limite textual');
    batch.pages.push(text);
    batch.digest=digest(batch);
    cache[id]=batch;
  }
  if(batch.pages.length!==urls.length) {
    if(batch.pages.length===start)throw new Error('AMM-MT: prazo esgotado');
    return {partial:true};
  }
  delete cache[id];
  const rawText=batch.pages.map((text,i)=>'[Página '+(i+1)+']\n'+text).join('\n\n');
  return {...item,rawText,summary:rawText.slice(0,1800),articleUrl:item.url,
    articleReader:'amm_mt_svg_textual',contentProvenance:'pagina_original'};
}

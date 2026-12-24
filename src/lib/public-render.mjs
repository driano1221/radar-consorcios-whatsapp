import {execFile} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {load} from 'cheerio';
import {normalizeWhitespace} from './text.mjs';
import {compareAlternative,bodyQuantityConflict} from './alternative-match.mjs';

const run=promisify(execFile);
// Only known article routes, after a successful HTML response. No browser
// fallback on denial, throttling, login, a challenge or a reader disagreement.
export function renderable(url,html){
  if(!/^https:\/\/(?:jornal\.paranacentro\.com\.br\/noticia\/\d+|www\.jornalpontagrossa\.com\.br\/noticia\/\d+|www\.monsterconcursos\.com\.br\/blog)\/[a-z0-9-]+\/?$/.test(url))return false;
  const $=load(html);
  if($('form input[type=password], [data-sitekey], iframe[src*="captcha"], .paywall').length||
     /recaptcha|hcaptcha|cf-chl-|verify you are human|challenge-platform|acesso restrito|exclusivo para assinantes/i.test(html))return false;
  return Boolean($('#app,#__next,#root,[ng-app]').length && $('script[src]').length);
}
export async function chromeDom(url){
  // Chrome headless creates a fresh temporary profile. Leave sandbox and TLS
  // checks enabled. Do not inherit CI secrets, a personal profile or stdin.
  const profile=await mkdtemp(join(tmpdir(),'radar-chrome-'));
  try{
  const {stdout}=await run('google-chrome',['--headless','--disable-extensions','--user-data-dir='+profile,
    '--disable-background-networking','--disable-sync','--no-first-run','--incognito',
    '--virtual-time-budget=4000','--dump-dom',url],{env:{PATH:process.env.PATH,LANG:'C.UTF-8'},
    timeout:12000,maxBuffer:2000000,windowsHide:true,killSignal:'SIGKILL'});
  return stdout;
  }finally{await rm(profile,{recursive:true,force:true});}
}
export function browserReader({render=chromeDom,limit=1}={}){
  let remaining=limit;
  return async (item,html)=>{
    if(!remaining||!renderable(item.url,html))return null;
    remaining--;
    try{
      const dom=await render(item.url),$=load(dom);
      if($('link[rel=canonical]').attr('href')!==item.url||$('article').length!==1||
        $('form input[type=password], [data-sitekey], .paywall, #challenge-form').length)return null;
      const title=normalizeWhitespace($('h1').first().text());
      if(!compareAlternative(item,{title}).eligible)return null;
      const article=$('article');
      article.find('script,style,form,nav,header,footer,aside,iframe,[hidden]').remove();
      const text=normalizeWhitespace(article.find('p').toArray().map(p=>$(p).text()).join(' '));
      if(text.length<500||bodyQuantityConflict(item.title,text)||
        /verifique que voc[eê]|captcha|assine para|exclusivo para assinantes|continue lendo|…\s*$/i.test(text))return null;
      return {...item,articleUrl:item.url,articleReader:'chrome_publico',contentProvenance:'pagina_original',
        rawText:text,summary:text.slice(0,1800),previewOnly:true};
    }catch{return null;}
  };
}

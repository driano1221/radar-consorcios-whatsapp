import fs from 'node:fs';
import {sources} from '../src/lib/collection-window.mjs';
const runs=Object.values(JSON.parse(fs.readFileSync('state/news-state.json','utf8')).runs)
  .filter(r=>r.at && Array.isArray(r.health)).sort((a,b)=>a.at.localeCompare(b.at));
const result=new Map();
let prior,largest=0;
for(const run of runs) {
  const at=Date.parse(run.at);
  if(prior) largest=Math.max(largest,at-prior);
  prior=at;
  const seen=new Map();
  for(const {name,status,limited} of run.health) {
    if(!name || ['DeepSeek','Texto das páginas originais'].includes(name)) continue;
    const ok=status==='ok' && !limited;
    if(!seen.has(name)|| !ok) seen.set(name,ok?'ok':status==='disabled'?'off':'partial');
  }
  for(const [name,status] of seen) {
    if(!result.has(name))result.set(name,{ok:0,off:0,partial:0,longest:0,first:at});
    const r=result.get(name);
    r[status]++;
    if(status==='ok') {
      if(r.last) r.longest=Math.max(r.longest,at-r.last);
      r.last=at;
    }
  }
}
const minutes=ms=>Math.round(ms/60000);
const table=[['fonte','rodadas_ok','parciais_ou_falhas','desativadas','maior_intervalo_entre_ok_min','ultimo_ok_utc','min_desde_ultimo_ok_ate_ultima_coleta']];
for(const [name,r] of result) {
  const row=[name,r.ok,r.partial,r.off,r.ok>=2?minutes(r.longest):'',r.last?new Date(r.last).toISOString():'',r.last?minutes(prior-r.last):''];
  table.push(row);
  if(sources.includes(name))console.log(row.join(' '));
}
console.log({runs:runs.length,first:runs[0].at,last:runs.at(-1).at,sources:result.size,largest:minutes(largest)});
if(process.argv.includes('--csv'))fs.writeFileSync('docs/intervalos-fase-4.csv','\ufeff'+table.map(row=>row.map(s=>'"'+String(s).replaceAll('"','""')+'"').join(';')).join('\n')+'\n');

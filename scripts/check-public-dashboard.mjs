import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {hydrateSnapshot,hydrateTable} from '../dashboard/src/snapshot-loader.mjs';
import {newsRecord,newsCsv} from '../dashboard/src/news-view.mjs';
import {buildResults} from '../dashboard/src/results-model.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, 'dashboard', 'dist');
// Pages permite até 1 GB por site. Reserve margem e conte todo o artefato,
// incluindo o JSON de compatibilidade, as partes, o CSV e os recursos estáticos.
const siteBudget = 750_000_000;
const entries = await readdir(directory, { recursive: true, withFileTypes: true });
const fileSizes = await Promise.all(entries.filter(entry => entry.isFile())
  .map(async entry => (await stat(path.join(entry.parentPath, entry.name))).size));
const siteBytes = fileSizes.reduce((total, bytes) => total + bytes, 0);
if (siteBytes > siteBudget) {
  throw new Error(`Pacote público de ${(siteBytes / 1_000_000).toFixed(2)} MB excede o orçamento de 750 MB`);
}
const [raw, versionRaw, size] = await Promise.all([
  readFile(path.join(directory, 'data.json'), 'utf8'),
  readFile(path.join(directory, 'version.json'), 'utf8'),
  stat(path.join(directory, 'data.json')),
]);
const data = JSON.parse(raw);
const version = JSON.parse(versionRaw);
if (!data.public) throw new Error('O pacote não foi gerado no modo público.');
if (data.items.some((item) => item.fullText)) throw new Error('Texto integral entrou no pacote público.');
if(data.items.some(item=>item.baseDecision==='processando'&&item.hasFullText))
  throw new Error('Íntegra disponível parada em processamento; concluir a triagem antes de publicar.');
if (data.items.some((item) => item.alternativeSources?.some(source => source.fullText)))
  throw new Error('Texto integral de fonte alternativa entrou no pacote público.');
if (version.generatedAt !== data.generatedAt || version.lastCollectionAt !== data.lastCollectionAt)
  throw new Error('Versão e dados do painel não correspondem.');
if (/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(raw) ||
    /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/.test(raw) || /\b\d{10,20}@g\.us\b/.test(raw))
  throw new Error('Identificador pessoal detectado no pacote público.');
const csv=await readFile(path.join(directory,'noticias.csv'),'utf8');
if(csv!==newsCsv(data.items)) throw new Error('Campos públicos e CSV divergentes');
const confirmed=data.items.filter(i=>i.baseDecision==='confirmado');
const eventRows=new Map(data.baseTables.find(t=>t.id==='eventos').rows.map(r=>[r.id,r]));
for(const item of confirmed){
  const meta=item.metadata, record=newsRecord(item), event=eventRows.get(item.id);
  if(!meta || !event || event.decisao_base!=='confirmado' || event.consorcio!==record.consortium ||
      event.uf!==record.uf || event.municipio!==record.municipality) throw new Error('Validação cadastral divergente: '+item.id);
  for(const field of [meta.consortium,meta.uf,meta.municipality]){
    if(!['ausente','a conferir','documentado','revisado','não aplicável'].includes(field.status) ||
        (['documentado','revisado'].includes(field.status) && (!field.value || !field.basis))) throw new Error('Campo sem comprovação: '+item.id);
  }
  const accepted=!meta.warnings.length && [meta.consortium,meta.uf,meta.municipality].every(f=>['documentado','revisado','não aplicável'].includes(f.status));
  if(accepted!==meta.accepted) throw new Error('Aceite cadastral inconsistente: '+item.id);
}
const fullyValidated=confirmed.filter(item=>item.metadata.accepted);
if (fullyValidated.length!==data.stats.confirmed || data.stats.editoriallyAccepted!==confirmed.length ||
    confirmed.length-fullyValidated.length!==data.stats.metadataPending || buildResults(data).confirmedCount!==fullyValidated.length ||
    data.items.some(i=>(newsRecord(i).decision==='Confirmada')!==(i.baseDecision==='confirmado' && i.metadata?.accepted===true)) ||
    confirmed.some(i=>eventRows.get(i.id).decisao_publica!==newsRecord(i).decision))
  throw new Error('Decisão pública, cadastro, CSV e indicadores divergentes.');
const manifestRaw=await readFile(path.join(directory,'snapshot.json'),'utf8');
const manifest=JSON.parse(manifestRaw);
if(Buffer.byteLength(manifestRaw)>1_000_000)throw new Error('Manifesto público excede 1 MB');
const checked=new Set();
const localFetch=async url=>{
  const relative=String(url).replace(/^\.\//,'');
  if(!/^parts\/(?:items|table-[a-z-]+)-[a-f0-9]{64}\.json$/.test(relative))throw new Error('Parte fora da pasta pública');
  const bytes=await readFile(path.join(directory,relative));
  if(bytes.length>2_000_000)throw new Error('Parte pública excede 2 MB');
  checked.add(relative);
  return new Response(bytes,{headers:{'content-type':'application/json'}});
};
const hydrated=await hydrateSnapshot(manifest,localFetch);
for(const period of ['all','30d','7d'])for(const mode of ['discovery','occurrence']){
  if(JSON.stringify(buildResults(hydrated,{period,mode}))!==JSON.stringify(buildResults(data,{period,mode})))
    throw new Error('Indicadores dependem da ordem de abertura das tabelas');
}
for(const table of hydrated.baseTables||[]){
  const loaded=await hydrateTable(table,manifest.generatedAt,localFetch);
  const original=data.baseTables.find(t=>t.id===table.id);
  if(JSON.stringify(loaded.rows)!==JSON.stringify(original?.rows))throw new Error('Linhas foram perdidas no particionamento');
}
if(JSON.stringify(hydrated.items)!==JSON.stringify(data.items)||manifest.generatedAt!==data.generatedAt)throw new Error('Publicações divergiram no particionamento');
if (data.items.length !== data.stats.documents + data.stats.acts)
  throw new Error('Quantidade de publicações e atos não corresponde aos registros do painel.');
console.log(`[painel] Validado sem perda: ${data.stats.documents} publicações e ${data.stats.acts} atos; manifesto ${(Buffer.byteLength(manifestRaw)/1000).toFixed(0)} KB; ${checked.size} partes, até 2 MB cada. Compatibilidade ${(size.size/1_000_000).toFixed(2)} MB. Pacote ${(siteBytes/1_000_000).toFixed(2)} MB de 750 MB.`);

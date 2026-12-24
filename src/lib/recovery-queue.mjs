// Order pending documents by the time their reading became due. Keep the existing
// source and run budgets. Re-observation of a headline must not reset its place.
export function planRecovery(rows,{limit,alternateById=new Map(),pendingTriage=false,interleave=false,paused=()=>false}){
  const due=row=>row.article_next_attempt_at || row.article_attempted_at || row.primeira_coleta || '';
  const legal=row=>Number(/ades[aã]o|ingresso|ratifica|cria[cç][aã]o|retirada|desligamento/i.test(row.titulo));
  const sorted=[...rows].sort((a,b)=>pendingTriage
    ? due(a).localeCompare(due(b)) || a.id.localeCompare(b.id)
    : (a.article_attempted_at || '').localeCompare(b.article_attempted_at || '') || legal(b)-legal(a) || b.ultima_coleta.localeCompare(a.ultima_coleta));
  const counts=new Map(),deferred=new Map(),selected=[],round=new Map();
  for(const row of sorted){
    const url=alternateById.get(row.id) || row.article_resolved_url || row.article_url || row.url;
    let host;
    try {host=new URL(url).hostname;} catch {host='url inválida';}
    const source=host==='news.google.com'?row.fonte:host;
    if(paused(url)){deferred.set(row.id,'leitura adiada por recuo do servidor');continue;}
    const count=counts.get(source)||0;
    round.set(row,count);
    if(selected.length>=limit) deferred.set(row.id,'limite de documentos da rodada');
    else if(count>=3) deferred.set(row.id,'limite por fonte da rodada');
    else {selected.push(row);counts.set(source,count+1);}
  }
  // Preserve oldest-first selection and source caps. Within the selected
  // batch give each host its first turn before a slow host gets its second.
  if(interleave)selected.sort((a,b)=>round.get(a)-round.get(b));
  return {selected,deferred};
}

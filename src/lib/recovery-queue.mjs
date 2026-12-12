// Order pending documents by the time their reading became due. Keep the existing
// source and run budgets. Re-observation of a headline must not reset its place.
export function planRecovery(rows,{limit,alternateById=new Map(),pendingTriage=false}){
  const due=row=>row.article_next_attempt_at || row.article_attempted_at || row.primeira_coleta || '';
  const legal=row=>Number(/ades[aã]o|ingresso|ratifica|cria[cç][aã]o|retirada|desligamento/i.test(row.titulo));
  const sorted=[...rows].sort((a,b)=>pendingTriage
    ? due(a).localeCompare(due(b)) || a.id.localeCompare(b.id)
    : (a.article_attempted_at || '').localeCompare(b.article_attempted_at || '') || legal(b)-legal(a) || b.ultima_coleta.localeCompare(a.ultima_coleta));
  const counts=new Map(),deferred=new Map(),selected=[];
  for(const row of sorted){
    const url=alternateById.get(row.id) || row.article_resolved_url || row.article_url || row.url;
    let host;
    try {host=new URL(url).hostname;} catch {host='url inválida';}
    const source=host==='news.google.com'?row.fonte:host;
    const count=counts.get(source)||0;
    if(selected.length>=limit) deferred.set(row.id,'limite de documentos da rodada');
    else if(count>=3) deferred.set(row.id,'limite por fonte da rodada');
    else {selected.push(row);counts.set(source,count+1);}
  }
  return {selected,deferred};
}

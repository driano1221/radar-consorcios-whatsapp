const extraHours = 7*24;
export function pdfInput(row) {
  const url=row.article_resolved_url || row.article_url || row.url || '';
  return /\.pdf(?:[?#]|$)/i.test(url) ||
    ['destino_pdf','ocr_pendente'].includes(row.article_recovery_reason);
}

// A janela do coletor é independente da validade de publicação. Atrasos normais
// já cabem nos sete dias. Nunca alargar a janela de alertas ou do resumo.
export function sourceWindow(state,name,now,lookbackHours) {
  const last=Date.parse(state.collectionThrough?.[name]);
  const hour=3600000;
  const floor=now.getTime()-lookbackHours*hour;
  const valid=Number.isFinite(last) && last<=now.getTime();
  const wanted=valid ? Math.min(floor,last-hour) : floor;
  const from=Math.max(wanted,floor-extraHours*hour);
  return {since:new Date(from),uncoveredMs:valid?Math.max(0,from-last):null};
}

export const sources=['Google News','Querido Diário','Feeds RSS','Scrapers web','SAPL','CIGA'];
export function planCoverage(health,now,extra=[]) {
  const plan={};
  for(const name of [...sources,...extra]) {
    const records=health.filter(h=>h.name===name);
    if(records.length && records.every(h=>h.status==='ok' && !h.limited))
      plan[name]=now.toISOString();
  }
  return plan;
}

export function advanceCoverage(state,plan,extra=[]) {
  for(const [name,through] of Object.entries(plan)) {
    if(![...sources,...extra].includes(name) || typeof through!=='string' || !Number.isFinite(Date.parse(through)) ||
      new Date(through).toISOString()!==through) throw Error('Marcador de coleta inválido');
    state.collectionThrough ||= {};
    if(!state.collectionThrough[name] || state.collectionThrough[name]<through) state.collectionThrough[name]=through;
  }
}

export function autoOcr(row,requested,missing,budget) {
  if(!missing.length) return false;
  if(requested) return true;
  return (row.triagem_automatica?.status==='processando' || row.decisao_base==='processando') &&
    missing.length<=budget && missing.length<=20;
}

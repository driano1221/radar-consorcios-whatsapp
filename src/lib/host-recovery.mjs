// Only actual 429 responses can pause a host. A local deferral must not
// consume one of the reading attempts or look like a fresh HTTP failure.
export function hostRecovery(pauses={},clock=Date.now) {
  const hostOf = input => {
    try {return new URL(input?.url || input).hostname;}catch{return '';}
  };
  for(const [host,end] of Object.entries(pauses))if(!Number.isFinite(end)||end<=clock())delete pauses[host];
  const until = url => {
    const end=pauses[hostOf(url)];
    return Number.isFinite(end)&&end>clock()?end:0;
  };
  function protect(transport){
    return async (url,opts)=>{
      if(until(url))throw Object.assign(new Error('Leitura adiada por recuo do servidor'),{code:'HOST_PAUSED'});
      const res=await transport(url,opts);
      const host=hostOf(url);
      if(host&&res.status===429) {
        const raw=res.headers?.get('retry-after')?.trim()||'';
        const at=clock();
        const end=/^\d+$/.test(raw)?at+Number(raw)*1000:Date.parse(raw);
        const safe=Number.isSafeInteger(end)&&end<=8640000000000000?end:0;
        pauses[host]=Math.max(until(url),safe,at+15*60000);
      }
      return res;
    };
  }
  return {until,protect,pauses};
}

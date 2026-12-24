// Measure real HTTP starts, including retries. Never record URLs, cookies, bodies or raw headers.
export function createHttpAudit(clock = Date.now, gate) {
  const samples = [];
  function observe(source, transport = fetch) {
    const measured = async (input, options) => {
      let host;
      try { host = new URL(input?.url || input).hostname; } catch { host = 'unknown'; }
      const sample = { host, source, start: clock(), status: 'network' };
      samples.push(sample);
      try {
        const response = await transport(input, options);
        sample.status = response.status;
        const raw = response.headers?.get?.('retry-after');
        if (raw) {
          const ms = /^\d+$/.test(raw) ? Number(raw)*1000 : Date.parse(raw)-clock();
          if (Number.isSafeInteger(ms)) sample.retryAfterMs = Math.max(ms,0);
        }
        return response;
      } catch (error) {
        if (['TimeoutError','AbortError'].includes(error?.name)) sample.status = 'timeout';
        throw error;
      } finally {
        sample.end = clock();
      }
    };
    return gate ? gate.protect(measured) : measured;
  }

  function report() {
    return [...new Set(samples.map(s => s.host))].map(host => {
      const calls = samples.filter(s => s.host === host);
      const failures = calls.filter(s => [403,429].includes(s.status)).sort((a,b)=>a.end-b.end);
      const tally = list => list.reduce((counts,s)=>{
        counts[s.status] = (counts[s.status] || 0)+1;
        return counts;
      },{});
      const first = failures[0];
      const gaps = calls.slice(1).map((s,i)=>s.start-calls[i].start);
      return {
        host, attempts: calls.length, responses: tally(calls),
        bySource: Object.fromEntries([...new Set(calls.map(s=>s.source))].map(source =>
          [source,tally(calls.filter(s=>s.source===source))])),
        minGapMs: gaps.length ? Math.min(...gaps) : null,
        meanGapMs: gaps.length ? Math.round((calls.at(-1).start-calls[0].start)/gaps.length) : null,
        meanHeadersMs: Math.round(calls.reduce((n,s)=>n+s.end-s.start,0)/calls.length),
        firstBlock: first ? {
          at: new Date(first.end).toISOString(), source: first.source, status: first.status,
          requestNumber: calls.indexOf(first)+1, elapsedMs: first.end-calls[0].start,
          prior2xx: calls.filter(s=>s.end<first.end && s.status>=200 && s.status<300).length,
          gapMs: gaps[calls.indexOf(first)-1] ?? null,
          retryAfterMs: first.retryAfterMs ?? null,
          startsAfterBlock: calls.filter(s=>s.start>first.end).length,
        } : null,
        retryHeaders: failures.filter(s=>s.retryAfterMs!=null).length,
        longestRetryMs: failures.reduce((max,s)=>s.retryAfterMs==null ? max : Math.max(max,s.retryAfterMs),null),
      };
    });
  }
  return { observe, report };
}

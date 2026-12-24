import { createHttpAudit } from './lib/http-audit.mjs';
import {hostRecovery} from './lib/host-recovery.mjs';
import {sourceWindow,planCoverage} from './lib/collection-window.mjs';
import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadPublicationIndex, canAlert } from './lib/publication-index.mjs';
import { reviewedPending, isReviewedPending } from './lib/queued-review.mjs';
import { loadConfig } from './config.mjs';
import { classifyItem } from './lib/classifier.mjs';
import {
  loadState,
  markSeen,
  enqueuePending,
  listPending,
  reclassifyPending,
  markPendingFailure,
  pruneState,
  saveState,
  selectUnseen,
  countSentToday,
  alertMessageId,
} from './lib/dedupe.mjs';
import { formatRunSummary, formatScraperSummary, formatWhatsAppMessage } from './lib/format.mjs';
import { fetchGoogleNews } from './lib/sources/google-news.mjs';
import { fetchQueridoDiario } from './lib/sources/querido-diario.mjs';
import { fetchRssFeeds } from './lib/sources/rss-feeds.mjs';
import { fetchWebScrapers } from './lib/sources/web-scrapers.mjs';
import { sendMessages } from './lib/whatsapp.mjs';
import { buildSourceFunnel, formatSourceFunnel } from './lib/run-metrics.mjs';
import { observeRun } from './lib/history.mjs';
import { fetchSapl } from './lib/sources/sapl.mjs';
import { fetchCiga } from './lib/sources/ciga.mjs';
import { presentItem } from './lib/message-presentation.mjs';
import { applyAiReview, reviewQueue, shouldReviewWithAi } from './lib/ai-review.mjs';
import { itemId } from './lib/dedupe.mjs';
import { recordRunDecisions } from './lib/decision-ledger.mjs';
import { enrichArticles, classifyEnrichedItem } from './lib/article-enrichment.mjs';
import { applyEditorialGuard, loadConfirmedEventRegistry, loadEditorialGuard } from './lib/editorial-guard.mjs';
import { resolveArticlePreviews } from './lib/preview-resolution.mjs';
import { decidePublication, isNotifiable } from './lib/publication-gate.mjs';
import { applySimpleTriage,wasQueuedAsConfirmed } from './lib/simple-triage.mjs';
import { isWhatsAppCategoryAllowed } from './lib/whatsapp-policy.mjs';
import { fileURLToPath } from 'node:url';
import { persistArticleTexts, reuseArticleTexts } from './lib/article-text-store.mjs';

async function appendGitHubSummary(markdown) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
}

async function main() {
  const config = await loadConfig();
  if ((config.sendEnabled || config.aiPreview) && config.aiReviewEnabled && !process.env.DEEPSEEK_API_KEY) {
    throw new Error('DEEPSEEK_API_KEY ausente; envio e prévia com IA suspensos para não mostrar itens sem revisão.');
  }
  const started=new Date();

  const state = await loadState(config.stateFile);
  const sinceFor=name=>{
    const {since,uncoveredMs}=sourceWindow(state,name,started,config.lookbackHours);
    if(uncoveredMs>0) console.warn('[cobertura] %s com %d min fora da janela',name,Math.ceil(uncoveredMs/60000));
    return since;
  };
  const webNames=config.webScrapers.sites.map(s=>s.name);
  const cursorPlan = path.join(config.outputDir, 'gazette-cursors.json');
  if (config.persistState) {
    await mkdir(config.outputDir, { recursive: true });
    await writeFile(cursorPlan, '{}\n', 'utf8');
  }
  const catalogDirectory = fileURLToPath(new URL('../data/catalogo/', import.meta.url));
  const [editorialGuard, confirmedEvents] = await Promise.all([
    loadEditorialGuard(catalogDirectory), loadConfirmedEventRegistry(catalogDirectory),
  ]);
  console.log(`[revisão] ${editorialGuard.size} decisões editoriais recuperadas (aceites, descartes e duplicatas).`);
  console.log(`[episódios] ${confirmedEvents.size} atos formais com identidade confirmada no catálogo.`);
  pruneState(state, config.stateRetentionDays, config.pendingRetentionDays);

  console.log('Consultando janelas por fonte, com sobreposição.');
  const pauses=state.readingPauses ||= {};
  try{
    const prior=JSON.parse(await readFile('data/catalogo/recuperacao-inteligente.json','utf8'));
    for(const [host,end] of Object.entries(prior.pauses||{}))pauses[host]=Math.max(pauses[host]||0,end);
  }catch(error){if(error.code!=='ENOENT')console.warn('[recuperação] Recuos anteriores indisponíveis.');}
  const httpAudit = createHttpAudit(Date.now,hostRecovery(pauses));
  const sourceRequests = [
    ['Google News', () => fetchGoogleNews(config.googleNews, sinceFor('Google News'))],
    ['Querido Diário', () => fetchQueridoDiario(config.queridoDiario, sinceFor('Querido Diário'))],
    ['Feeds RSS', () => fetchRssFeeds(config.rssFeeds, sinceFor('Feeds RSS'))],
    ['Scrapers web', () => fetchWebScrapers({ ...config.webScrapers, httpAudit, sinceFor, gazetteState: state }, sinceFor('Scrapers web'))],
    ['SAPL', () => fetchSapl(config.sapl, sinceFor('SAPL'))],
    ['CIGA', () => fetchCiga(config.ciga, sinceFor('CIGA'))],
  ];
  const results = await Promise.allSettled(
    sourceRequests.map(async ([name, request]) => {
      const startedAt = Date.now();
      const value = await request();
      return { name, value, durationMs: Date.now() - startedAt };
    }),
  );
  const collected = [];
  const gazetteCursors = {};
  let scraperDiagnostics = [];
  let successfulSources = 0;
  const sourceHealth = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      const { value, durationMs } = result.value;
      const payload = Array.isArray(value) ? { items: value, ok: true, diagnostics: [] } : value;
      Object.assign(gazetteCursors, payload.gazetteCursors || {});
      if (payload.ok !== false) successfulSources += 1;
      collected.push(...payload.items);
      if (sourceRequests[index][0] === 'Scrapers web') {
        scraperDiagnostics = payload.diagnostics || [];
      }
      sourceHealth.push({
        name: sourceRequests[index][0], status: payload.ok === false ? 'error' : payload.degraded ? 'degraded' : 'ok',
        ...(payload.limited === true ? { limited: true } : {}),
        itemCount: payload.items.length, durationMs,
      });
      sourceHealth.push(...(payload.diagnostics || []));
      console.log(
        `[fonte] ${sourceRequests[index][0]}: ${payload.items.length} item(ns) em ${durationMs} ms`,
      );
    }
    else {
      sourceHealth.push({
        name: sourceRequests[index][0], status: 'error', itemCount: 0,
        message: result.reason.message,
      });
      console.warn(`[fonte] ${sourceRequests[index][0]}: ${result.reason.message}`);
    }
  }
  if (config.persistState) await writeFile(cursorPlan, JSON.stringify({...gazetteCursors,collectionThrough:planCoverage(sourceHealth,started,webNames)}, null, 2) + '\n', 'utf8');
  const cached = await reuseArticleTexts(catalogDirectory, collected);
  const articleResult = await enrichArticles(cached.items, { fetchImpl: httpAudit.observe('artigos') });
  if (config.persistState) await writeFile(path.join(config.outputDir,'http-collection.json'),
    JSON.stringify(httpAudit.report(),null,2)+'\n','utf8').catch(()=>console.warn('[diagnóstico] Não foi possível gravar as métricas HTTP da coleta.'));
  console.log(`[texto] ${cached.reused} leitura(s) integral(is) preservada(s) reutilizada(s).`);
  if (config.persistState) {
    const stored = await persistArticleTexts(catalogDirectory, articleResult.items);
    console.log(`[texto] ${stored} leitura(s) integral(is) nova(s) preservada(s) no catálogo.`);
  }
  sourceHealth.push({ name: 'Texto das páginas originais',
    status: articleResult.failed || articleResult.missingText.length ? 'degraded' : 'ok', itemCount: articleResult.enriched + cached.reused,
    message: `${articleResult.attempted} tentativa(s); ${articleResult.enriched} texto(s) obtido(s); ` +
      `${articleResult.missingText.length} sem texto aproveitável; ${articleResult.failed} erro(s) técnico(s); ${cached.reused} leitura(s) preservada(s) reutilizada(s).` });
  console.log(`[texto] ${articleResult.enriched}/${articleResult.attempted} páginas enriquecidas; ` +
    `${articleResult.missingText.length} sem texto aproveitável; ${articleResult.failed} erros técnicos.`);
  for (const gap of articleResult.missingText) {
    console.log(`[texto] sem texto (${gap.reason}): ${gap.source} — ${gap.title.slice(0, 120)} — ${gap.url}`);
  }
  let classified = articleResult.items.map((item, index) => {
    const guarded = applyEditorialGuard(classifyEnrichedItem(item, collected[index]), editorialGuard);
    const classifiedItem = { ...guarded, ruleClassification: guarded.classification };
    return config.aiReviewEnabled
      ? applyAiReview(classifiedItem, state.aiReviews?.[itemId(classifiedItem)]) : classifiedItem;
  });
  let previewReviewCalls = 0;
  let previewReviewAudit = [];
  if (config.aiReviewEnabled && (config.sendEnabled || config.aiPreview)) {
    const resolution = await resolveArticlePreviews(classified, collected, state, {
      apiKey: process.env.DEEPSEEK_API_KEY,
      maxCallsRun: Math.min(3, config.maxAiReviewsPerRun),
      maxCallsDay: config.maxAiReviewsPerDay,
    });
    classified = resolution.items;
    previewReviewCalls = resolution.callsRun;
    previewReviewAudit = resolution.audit;
    console.log(`[segunda passagem] ${resolution.callsRun} revisão(ões) de artigo; ` +
      `${classified.filter((item) => item.triageResolution?.decision === 'adotado').length} adotado(s); ` +
      `${classified.filter((item) => item.triageResolution?.decision === 'descartado').length} descartado(s).`);
  }
  const publicationOptions = { lookbackHours: config.lookbackHours, minimumScore: config.minimumScore,
    sourceActivations: config.webScrapers?.sites?.filter((site) => site.alertsFrom) || [] };
  classified = classified.map((item) => applySimpleTriage(decidePublication(item, publicationOptions)));
  if (!successfulSources) throw new Error('Todas as fontes falharam; o radar não continuará.');
  const relevant = classified
    .filter((item) => isNotifiable(item, config.minimumScore))
    .sort((a, b) => {
      const scoreDifference = b.classification.score - a.classification.score;
      return scoreDifference || new Date(b.publishedAt) - new Date(a.publishedAt);
    });
  const previewRelevant = relevant.filter((item) => item.previewOnly);
  const publishableRelevant = relevant.filter((item) => !item.previewOnly && isWhatsAppCategoryAllowed(item));
  const sentToday = countSentToday(state);
  const remainingToday = Math.max(0, config.maxPostsPerDay - sentToday);
  const candidates = selectUnseen(publishableRelevant, state, { confirmedEvents });
  const publications = candidates.length || listPending(state).length
    ? await loadPublicationIndex(catalogDirectory, state, { incoming: candidates, ...publicationOptions }) : new Map();
  const allowed = item => canAlert(publications, item, state, { confirmedEvents, ...publicationOptions });
  const discovered = candidates.filter(allowed);
  if (candidates.length !== discovered.length)
    console.log('[trincheira] %d candidato(s) sem liberação para alerta.', candidates.length - discovered.length);
  if (config.sendEnabled) enqueuePending(state, discovered);
  if (config.sendEnabled) {
    const removed = reclassifyPending(state, config.minimumScore,
      (item, classification) => applyEditorialGuard({ ...item, classification }, editorialGuard).classification,
      (item, classification) => {
        if(!wasQueuedAsConfirmed(item))return false;
        const guarded = applySimpleTriage(decidePublication(applyEditorialGuard({ ...item, classification,
          ruleClassification:classification }, editorialGuard), publicationOptions));
        return isNotifiable(guarded, config.minimumScore) && isWhatsAppCategoryAllowed(guarded);
      });
    if (removed) console.log(`[fila] ${removed} item(ns) antigos descartados após reclassificação.`);
  }
  if (config.persistState) await saveState(config.stateFile, state);
  const approvalOptions = { confirmedEvents, editorialGuard, ...publicationOptions,
    scheduled: config.sendEnabled && config.persistState && process.env.GITHUB_EVENT_NAME === 'schedule' &&
      process.env.GITHUB_REF === 'refs/heads/main' && process.env.GITHUB_RUN_ATTEMPT === '1' };
  const available = (config.sendEnabled ? listPending(state) : discovered).filter(isWhatsAppCategoryAllowed).filter(allowed)
    .map(item => reviewedPending(item, state, approvalOptions)).filter(Boolean);
  const reviewResult = shouldReviewWithAi(config, remainingToday)
    ? await reviewQueue(available, state, {
      apiKey: process.env.DEEPSEEK_API_KEY,
      maxPosts: Math.min(config.maxPostsPerRun, remainingToday),
      maxCallsRun: Math.max(0, config.maxAiReviewsPerRun - previewReviewCalls),
      maxCallsDay: config.maxAiReviewsPerDay,
      isReviewedPending,
      selectable: item => {
        const triaged = applySimpleTriage(item);
        return triaged.catalogDecision === 'confirmado' && allowed(triaged);
      },
    }) : null;
  const unseen = (reviewResult?.selected || available.slice(0, Math.min(config.maxPostsPerRun, remainingToday)))
    .map(applySimpleTriage).filter(item => item.catalogDecision === 'confirmado')
    .filter(isWhatsAppCategoryAllowed).filter(allowed);
  if (reviewResult) {
    console.log(`[ia] ${reviewResult.callsRun} chamada(s); ${reviewResult.audit.filter((r) => r.status === 'approved').length} aprovado(s); ` +
      `${reviewResult.audit.filter((r) => r.status === 'rejected').length} rejeitado(s); ` +
      `${reviewResult.audit.filter((r) => ['deferred', 'disputed'].includes(r.status)).length} pendente(s).`);
  }
  const reviewFailures = [...previewReviewAudit, ...(reviewResult?.audit || [])]
    .filter(entry => entry.status === 'deferred' && entry.reason !== 'limite de chamadas');
  if (config.aiReviewEnabled && (config.sendEnabled || config.aiPreview))
    sourceHealth.push({ name: 'DeepSeek', status: reviewFailures.length ? 'degraded' : 'ok',
      itemCount: previewReviewCalls + (reviewResult?.callsRun || 0),
      ...(reviewFailures.length ? { message: reviewFailures.map(x => x.reason).join('; ') } : {}) });
  const finalClassified = classified.map((item) => decidePublication(config.aiReviewEnabled
    ? applyAiReview(item, state.aiReviews?.[itemId(item)]) : item, publicationOptions)).map(applySimpleTriage);
  if (config.persistState) recordRunDecisions(state, finalClassified, {
    minimumScore: config.minimumScore,
    relevant, discovered, selected: unseen,
    runId: process.env.GITHUB_RUN_ID || '',
  });
  observeRun(state, finalClassified, sourceHealth, config.minimumScore, new Date(),
    process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}:${process.env.GITHUB_RUN_ATTEMPT || 1}` : undefined);
  if (config.persistState) await saveState(config.stateFile, state);
  state.shortLinks ||= {};
  const presentedUnseen = [];
  for (const item of unseen) presentedUnseen.push(await presentItem(item, state.shortLinks));
  const scraperPreview = selectUnseen(previewRelevant, state, { confirmedEvents }).slice(0, 50);
  const scraperObservations = collected.filter((item) => item.scraper);
  const funnel = buildSourceFunnel({
    collected,
    classified,
    relevant,
    publishable: publishableRelevant,
    unseen: discovered,
    selected: unseen,
    minimumScore: config.minimumScore,
  });
  const funnelSummary = formatSourceFunnel(funnel);

  await mkdir(config.outputDir, { recursive: true });
  await writeFile(
    path.join(config.outputDir, 'candidates.json'),
    `${JSON.stringify(unseen, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'preview.txt'),
    `${presentedUnseen.map(formatWhatsAppMessage).join('\n\n──────────\n\n')}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'scraper-observations.json'),
    `${JSON.stringify(scraperObservations, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'scraper-candidates.json'),
    `${JSON.stringify(scraperPreview, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'scraper-health.json'),
    `${JSON.stringify(scraperDiagnostics, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'scraper-preview.txt'),
    `${scraperPreview.map(formatWhatsAppMessage).join('\n\n──────────\n\n')}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'source-funnel.json'),
    `${JSON.stringify(funnel, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(config.outputDir, 'source-funnel.md'), funnelSummary, 'utf8');
  await writeFile(
    path.join(config.outputDir, 'source-health.json'),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), sources: sourceHealth }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'article-enrichment-audit.json'),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), attempted: articleResult.attempted,
      enriched: articleResult.enriched, reused: cached.reused, technicalErrors: articleResult.failed,
      missingText: articleResult.missingText }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    path.join(config.outputDir, 'classification-audit.json'),
    `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      minimumScore: config.minimumScore,
      items: finalClassified.map(({ title, url, source, sourceUrl, kind, previewOnly, reviewReason,
        triageResolution, classification, aiReview, triage, catalogDecision, publicationDecision,
        publicationReason, publicationDateSource, sourcePublishedAt, eventAt, eventMonth, eventKey }) => ({
        title, url, source, sourceUrl, kind, previewOnly, reviewReason, triageResolution, classification, aiReview, triage,
        catalogDecision, publicationDecision, publicationReason, publicationDateSource,
        sourcePublishedAt, eventAt, eventMonth, eventKey,
      })),
    }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(config.outputDir, 'ai-review-audit.json'),
    `${JSON.stringify({ enabled: config.aiReviewEnabled, ...reviewResult,
      articlePreview: { audit: previewReviewAudit, callsRun: previewReviewCalls } }, null, 2)}\n`, 'utf8');

  console.log(
    `${collected.length} itens coletados; ${relevant.length} relevantes; ${discovered.length} novos candidatos; ` +
      `${config.sendEnabled ? listPending(state).length : 0} em fila; ${unseen.length} selecionado(s); ` +
      `${scraperPreview.length} candidato(s) de scraper em previa; ` +
      `${sentToday}/${config.maxPostsPerDay} enviados hoje.`,
  );
  const scraperSummary = formatScraperSummary(
    scraperPreview,
    scraperObservations.length,
    scraperDiagnostics,
  );
  console.log(scraperSummary);
  console.log(funnelSummary);

  if (!config.sendEnabled) {
    console.log(`SEND_ENABLED=false: prévia concluída sem publicar no WhatsApp${reviewResult ? ', já com a revisão da IA' : ' (sem revisão da IA; use ai_preview para incluí-la)'}.`);
    const summary = formatRunSummary(presentedUnseen, false);
    console.log(summary);
    await appendGitHubSummary(`${summary}\n${scraperSummary}\n${funnelSummary}`);
    return;
  }

  if (!config.groupId) throw new Error('Defina WHATSAPP_GROUP_ID antes de habilitar o envio.');
  if (!unseen.length) {
    await saveState(config.stateFile, state);
    await appendGitHubSummary(`${formatRunSummary([], true)}\n${scraperSummary}\n${funnelSummary}`);
    return;
  }

  const payload = unseen.map((item, index) => ({ item, presented: presentedUnseen[index],
    text: formatWhatsAppMessage(presentedUnseen[index]), messageId: alertMessageId(item) }));
  await saveState(config.stateFile, state);
  let sent;
  try {
    sent = await sendMessages({
      authDir: config.authDir,
      groupId: config.groupId,
      messages: payload,
      beforeSend: ({ item }) => allowed(item) && Boolean(reviewedPending(item, state, approvalOptions)),
      delayMs: config.messageDelayMs,
      onSent: async (entry) => {
        markSeen(state, entry.item);
        await saveState(config.stateFile, state);
      },
    });
  } catch (error) {
    markPendingFailure(state, unseen, error);
    await saveState(config.stateFile, state);
    if (config.persistState && process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, 'delivery_failed=true\n', 'utf8');
    }
    throw error;
  }
  await appendGitHubSummary(
    `${formatRunSummary(sent.map((entry) => entry.presented), true)}\n${scraperSummary}\n${funnelSummary}`,
  );
  console.log(`${sent.length} mensagem(ns) publicada(s) no grupo.`);
}

main().then(() => setTimeout(() => process.exit(0), 500)).catch((error) => {
  console.error(error.stack || error.message);
  setTimeout(() => process.exit(1), 500);
});

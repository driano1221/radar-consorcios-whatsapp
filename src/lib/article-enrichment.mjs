import * as cheerio from 'cheerio';
import googleNewsDecoder from 'google-news-url-decoder';
import { fetchWithRetry } from './http.mjs';
import {paymentRoute,readPayment,embeddedArticle} from './recovery-readers.mjs';
import { normalizeWhitespace } from './text.mjs';
import { classifyItem } from './classifier.mjs';
import {readAmmPages} from './amm-pages.mjs';
import { parseCnmArticle } from './cnm-reader.mjs';
import { readWithReadability, readWithTrafilatura } from './article-readers.mjs';
import { sourcePublicationDate } from './publication-date.mjs';
import { parseSigpubArticle, sigpubDate } from './sources/direct-gazettes.mjs';
import { setDefaultResultOrder } from 'node:dns';

// Prefer IPv4 where both families exist; never disable TLS or solve challenges.
setDefaultResultOrder('ipv4first');

const { GoogleDecoder } = googleNewsDecoder;
const decoder = new GoogleDecoder();
const SIGNAL = /cons[oó]rc|rateio|protocolo de inten[cç][oõ]es|ades[aã]o|desligamento|retirada/i;

function comparable(value) {
  return normalizeWhitespace(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function lacksArticleText(item) {
  const title = comparable(item.title || '');
  const summary = comparable(item.rawText || item.summary || '');
  if (item.contentProvenance === 'pagina_original' && summary.length >= 100) return false;
  return !summary || (summary.length >= 25 && title.includes(summary)) || summary.length < 1600;
}

function publicHttpUrl(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|\[?::1\]?$|fc|fd|fe80)/.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return '';
    return url.href;
  } catch { return ''; }
}

function canonicalArticleUrl(raw) {
  const url = publicHttpUrl(raw);
  if (!url) return '';
  const parsed = new URL(url);
  const tceId = parsed.hostname === 'www.tce.mg.gov.br' &&
    parsed.pathname.match(/\/(?:Noticia|noticia\/Detalhe)\/(\d+)$/i)?.[1];
  return tceId ? `https://www.tce.mg.gov.br/noticia/Detalhe/${tceId}` : url;
}

function extractTceMgText(html) {
  const $ = cheerio.load(html);
  const body = $('.conteudo').first().clone();
  body.find('script, style, nav, footer, aside, form, .breadcrumb').remove();
  return normalizeWhitespace(body.text());
}

export function parseCimceroArticle(data, id, expectedTitle) {
  const entry = data?.data?.noticia;
  if (!data?.response || String(entry?.id) !== String(id) || typeof entry?.body !== 'string') return null;
  const title = comparable(entry.title);
  const expected = comparable(expectedTitle);
  if (title.length < 8 || (expected && !expected.startsWith(title) && !title.startsWith(expected))) return null;
  // This public API is the source used by the portal's own React frontend.
  // Decode escaped markup, then remove navigation and read only noticia.body.
  const decoded = /&lt;\/?(?:p|div|h[1-6]|br)\b/i.test(entry.body) ? cheerio.load(entry.body).text() : entry.body;
  const $ = cheerio.load(decoded);
  $('script,style,form,nav').remove();
  $('p,li,h1,h2,h3,br').append(' ');
  const text = normalizeWhitespace($.text());
  if (text.length < 100) return null;
  return { text, title: entry.title.trim(), date: /^\d{4}-\d{2}-\d{2}/.exec(entry.data || '')?.[0] || '' };
}

export async function readHtmlResponse(response, maxBytes = 2_000_000) {
  if(!response.body)return '';
  const chunks=[];let size=0;
  for await(const chunk of response.body) {
    size+=chunk.byteLength;
    if(size>maxBytes)throw Object.assign(new Error('pagina_grande_demais'),{code:'HTML_LIMIT'});
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  const charset = response.headers.get('content-type')?.match(/charset\s*=\s*['"]?([^;'"\s]+)/i)?.[1];
  if (!charset || /^utf-?8$/i.test(charset)) return new TextDecoder('utf-8').decode(bytes);
  try { return new TextDecoder(charset).decode(bytes); }
  catch (error) {
    if (error.code !== 'ERR_ENCODING_NOT_SUPPORTED') throw error;
    // Invalid HTTP labels may coexist with a valid HTML declaration. Honor
    // that declaration (as a browser does), instead of guessing Latin-1.
    const head = new TextDecoder('latin1').decode(bytes.slice(0, 8192));
    const declared = head.match(/<meta\b[^>]*charset\s*=\s*["']?\s*([a-z0-9_-]+)/i)?.[1];
    if (declared) return new TextDecoder(declared).decode(bytes);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
}

export function extractArticleText(html) {
  const $ = cheerio.load(html);
  $('script, style, nav, footer, aside, header, form, noscript, .related, .comments, .advertisement').remove();
  const selectors = ['[itemprop="articleBody"]', 'article', '.entry-content', '.post-content', 'main'];
  for (const selector of selectors) {
    const text = normalizeWhitespace($(selector).first().text());
    if (text.length >= 250) return text;
  }
  const description = normalizeWhitespace($('meta[property="og:description"]').attr('content') ||
    $('meta[name="description"]').attr('content') || '');
  return description.length >= 100 ? description.slice(0, 1200) : '';
}

async function bounded(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('resolução do link expirou')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

export function isChallengePage(html) {
  const $ = cheerio.load(html);
  if (/^(?:just a moment|attention required|bot verification|verifica[cç][aã]o de seguran[cç]a)/i.test($('title').text().trim())) return true;
  if ($('#challenge-form, #challenge-running, #cf-challenge-running').length) return true;
  const hasChallengeScript = /cf-chl-|challenge-platform/i.test(html);
  $('script, style, noscript, nav, header, footer').remove();
  const visible = normalizeWhitespace($('body').text());
  if (/checking your browser before accessing|verify you are human|verifique que voc[eê] [eé] humano/i.test(visible)) return true;
  // Cloudflare can append passive JS detection to a complete, accessible article.
  // That script alone is NOT a challenge. We never execute it or solve CAPTCHA.
  return hasChallengeScript && visible.length < 250;
}

async function fetchPublicHtml(url, fetchImpl) {
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetchWithRetry(current, { fetchImpl, timeoutMs: 10000, retries: 1,
      maxRetryWaitMs: 5000,
      redirect: 'manual', headers: { 'user-agent': 'RadarConsorciosIPEA/0.2 (+pesquisa acadêmica)' } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const next = publicHttpUrl(new URL(response.headers.get('location') || '', current).href);
    if (!next) return null;
    current = next;
  }
  return null;
}

export async function enrichArticle(item, { fetchImpl = fetch, decode = (url) => decoder.decode(url),
  readability = readWithReadability, trafilatura = readWithTrafilatura, onFailure = () => {},
  onResolved = () => {}, requireOriginal = false, readBatch, renderPublic } = {}) {
  if ((!requireOriginal && !lacksArticleText(item)) || item.kind === 'gazette') return item;
  let articleUrl = canonicalArticleUrl(item.url);
  if (!articleUrl) { onFailure(item, 'url_invalida'); return item; }
  if (new URL(articleUrl).hostname === 'news.google.com') {
    const result = await bounded(decode(articleUrl), 12000);
    articleUrl = canonicalArticleUrl(result?.decoded_url);
    if (!result?.status || !articleUrl) { onFailure(item, 'google_news_nao_resolvido'); return item; }
  }
  onResolved(item, articleUrl);
  if (/\.pdf(?:$|\?)/i.test(articleUrl)) { onFailure(item, 'destino_pdf'); return item; }
  const parsedUrl = new URL(articleUrl);
  const sigpub=parsedUrl.hostname==='www.diariomunicipal.com.br' && parsedUrl.pathname.match(/^\/(amm-mg|ama|amp|femurn|aprece|famup|amupe)\/materia\/([a-f0-9]{8})\/?$/i);
  const cimceroId = parsedUrl.hostname === 'consorciopublico.ro.gov.br' && parsedUrl.pathname.match(/^\/noticias\/(\d+)(?:\/[^/]+)?\/?$/)?.[1];
  if (cimceroId) {
    const apiUrl = `https://cdn.consorciopublico.ro.gov.br/api/getnoticia?id=${cimceroId}`;
    const response = await fetchWithRetry(apiUrl, { fetchImpl, redirect: 'error', timeoutMs: 10000, retries: 1 });
    if (!response.ok) { onFailure(item, `cimcero_api_http_${response.status}`); return item; }
    const raw = await response.text();
    if (raw.length > 2_000_000) { onFailure(item, 'pagina_grande_demais'); return item; }
    const article = parseCimceroArticle(JSON.parse(raw), cimceroId, item.title);
    if (!article) { onFailure(item, 'cimcero_api_corpo_invalido'); return item; }
    return { ...item, articleUrl, apiUrl, rawText: article.text, summary: article.text.slice(0,1800),
      sourcePublishedAt: article.date, contentProvenance: 'pagina_original', articleReader: 'cimcero_api_publica',
      extractionDisagreement: false };
  }
  let response = await fetchPublicHtml(articleUrl, fetchImpl);
  let variantHtml = '', articleFetchUrl = '';
  // Public AMP route advertised by this publisher's rel=amphtml. It refers to
  // the same article ID; never substitute another publisher or a search page.
  if (response?.status === 403 && parsedUrl.hostname === 'araguaianoticia.com.br' &&
      /^\/noticia\/\d+\/[^/]+\/?$/.test(parsedUrl.pathname)) {
    const ampUrl = articleUrl.replace(/\/$/, '') + '/amp';
    const alternate = await fetchPublicHtml(ampUrl, fetchImpl);
    if (alternate?.ok && /text\/html/i.test(alternate.headers.get('content-type') || '')) {
      const html = await readHtmlResponse(alternate);
      if (html.length <= 2_000_000 && !isChallengePage(html)) {
        const canonical = cheerio.load(html)('link[rel="canonical"]').attr('href');
        if (canonicalArticleUrl(canonical)?.replace(/\/$/, '') === articleUrl.replace(/\/$/, '')) {
          response = alternate; variantHtml = html; articleFetchUrl = ampUrl;
        }
      }
    }
  }
  if (!response?.ok) { onFailure(item, `http_${response?.status || 'sem_resposta'}`); return item; }
  const contentType=response.headers.get('content-type')||'';
  if (!/text\/html/i.test(contentType)) { onFailure(item, /application\/pdf/i.test(contentType)?'destino_pdf':'destino_nao_html'); return item; }
  const length = Number(response.headers.get('content-length') || 0);
  // Official budget annexes can exceed the news limit. Still bound the stream;
  // read only the identified matter body, never truncate it to make a decision.
  const maxBytes=sigpub?12_000_000:2_000_000;
  if (length > maxBytes) { onFailure(item, 'pagina_grande_demais'); return item; }
  let html=variantHtml;
  try {html ||= await readHtmlResponse(response,maxBytes);}
  catch(error){if(error.code!=='HTML_LIMIT')throw error;onFailure(item,'pagina_grande_demais');return item;}
  if(parsedUrl.hostname==='amm.diariomunicipal.org' && /^\/publicacao\/\d+\/?$/.test(parsedUrl.pathname)) {
    try {
      const batch=await readBatch?.(html,{...item,url:articleUrl},fetchImpl);
      if(batch?.partial){onFailure(item,'paginas_em_andamento');return item;}
      if(batch)return {...batch,url:item.url};
      const pages=await readAmmPages(html,{...item,url:articleUrl},{fetchImpl});
      if(pages) return {...pages,url:item.url};
    } catch(error) {
      if(error.httpStatus){onFailure(item,'http_'+error.httpStatus);return item;}
      if(error.code==='HOST_PAUSED'){onFailure(item,'recuo_servidor');return item;}
      // O título da página que contém as imagens não é a íntegra do ato.
      onFailure(item,/fora do limite de leitura|excede limite/.test(error.message)
        ? 'limite_paginas_svg' : 'falha_leitura_svg');
      return item;
    }
  }
  const cnm = parseCnmArticle(html, articleUrl);
  if (cnm) return { ...item, articleUrl, rawText: cnm.text, summary: cnm.text.slice(0,1800),
    sourceTitle: cnm.title, sourcePublishedAt: cnm.date, contentProvenance: 'pagina_original',
    articleReader: 'cnm_inertia_publica', extractionDisagreement: false };
  // Alguns portais devolvem HTTP 200 para uma tela de desafio, não para a notícia.
  // Não a tratar como extração vazia nem tentar contornar a verificação.
  if (isChallengePage(html)) {
    onFailure(item, 'bloqueio_antibot'); return item;
  }
  if(sigpub) {
    const $=cheerio.load(html),published=sigpubDate($('.verificacao__dados dt').filter((_,el)=>$(el).text().trim()==='Publicada em').next('dd').text().trim());
    if(!published){onFailure(item,'sigpub_data_ausente');return item;}
    const stateCode={'amm-mg':'MG',ama:'AL',amp:'PR',femurn:'RN',aprece:'CE',famup:'PB',amupe:'PE'}[sigpub[1]];
    try {
      const read=parseSigpubArticle(html,{...item,url:articleUrl,publishedAt:published,gazetteCode:sigpub[2]},
        {url:`https://www.diariomunicipal.com.br/${sigpub[1]}/pesquisar`,stateCode,publish:true});
      return {...read,url:item.url,articleUrl,sourcePublishedAt:published,extractionDisagreement:false};
    }catch{onFailure(item,'sigpub_corpo_ou_identidade_invalida');return item;}
  }
  if(paymentRoute(articleUrl)){
    const payment=readPayment(html,articleUrl);
    if(!payment){onFailure(item,'pagamento_sem_identidade');return item;}
    return {...item,articleUrl,rawText:payment,summary:payment.slice(0,1800),
      articleReader:'pagamento_inertia_publico',contentProvenance:'pagina_original',extractionDisagreement:false};
  }
  const publication = sourcePublicationDate(html);
  const tceText = new URL(articleUrl).hostname === 'www.tce.mg.gov.br' ? extractTceMgText(html) : '';
  const [readerResult, trafilaturaResult] = await Promise.allSettled([
    Promise.resolve().then(() => readability(html, articleUrl)),
    Promise.resolve().then(() => trafilatura(html)),
  ]);
  const readerText = readerResult.status === 'fulfilled' ? normalizeWhitespace(readerResult.value) : '';
  const trafilaturaText = trafilaturaResult.status === 'fulfilled' ? normalizeWhitespace(trafilaturaResult.value) : '';
  // Leitura e pertinência são etapas diferentes: um corpo legível sem menção
  // a consórcio é evidência para descarte, não uma falha de recuperação.
  const validReader = readerText.length >= 100;
  const validTrafilatura = trafilaturaText.length >= 100;
  const text = tceText.length >= 100 ? tceText
    : validReader ? readerText : validTrafilatura ? trafilaturaText : extractArticleText(html);
  if (text.length < 100) {
    const embedded=embeddedArticle(html,articleUrl,item.title);
    if(embedded)return {...item,articleUrl,rawText:embedded,summary:embedded.slice(0,1800),
      articleReader:'artigo_jsonld',contentProvenance:'pagina_original',previewOnly:true};
    if(renderPublic && !response.redirected && (!response.url||response.url===articleUrl)){
      const rendered=await renderPublic({...item,url:articleUrl},html);
      if(rendered)return {...rendered,url:item.url};
    }
    onFailure(item, 'texto_ausente_ou_curto'); return item;
  }
  const readerCategory = validReader ? classifyItem({ ...item, summary: readerText.slice(0, 1800), rawText: readerText }).category : '';
  const trafilaturaCategory = validTrafilatura
    ? classifyItem({ ...item, summary: trafilaturaText.slice(0, 1800), rawText: trafilaturaText }).category : '';
  const incompleteComparison = !validReader || !validTrafilatura;
  const disagreement = !incompleteComparison && readerCategory !== trafilaturaCategory;
  return { ...item, articleUrl, summary: text.slice(0, 1800), rawText: text,
    ...(articleFetchUrl ? { articleFetchUrl, articleVariant: 'amp_publico' } : {}),
    sourcePublishedAt: publication?.date || item.sourcePublishedAt || '',
    sourceDateEvidence: publication?.source || item.sourceDateEvidence || '',
    contentProvenance: 'pagina_original', articleReader: text === tceText ? 'tce_mg_corpo'
      : validReader ? 'readability' : validTrafilatura ? 'trafilatura' : 'seletor_original',
    extractionCategories: { readability: readerCategory, trafilatura: trafilaturaCategory },
    extractionDisagreement: disagreement,
    previewOnly: Boolean(item.previewOnly || incompleteComparison || disagreement),
    reviewReason: disagreement ? 'Readability e Trafilatura discordaram da categoria; conferência humana necessária.'
      : incompleteComparison ? 'Um dos leitores não recuperou texto suficiente; conferência humana necessária.' : item.reviewReason || '' };
}

export async function enrichArticles(items, { limit = 12, concurrency = 3, includeUnsignaled = false,
  maxDurationMs = Infinity, requireOriginal = false, preserveOrder = false, ...deps } = {}) {
  const selected = items.map((item, index) => ({ item, index }))
    .filter(({ item }) => item.kind !== 'gazette' && (requireOriginal || lacksArticleText(item)) &&
      (includeUnsignaled || SIGNAL.test(item.title || '')))
    .sort((a, b) => preserveOrder ? a.index-b.index : Number(/ades[aã]o|ingresso|ratifica|cria[cç][aã]o|retirada|desligamento/i.test(b.item.title)) -
      Number(/ades[aã]o|ingresso|ratifica|cria[cç][aã]o|retirada|desligamento/i.test(a.item.title)))
    .slice(0, limit);
  const output = [...items];
  let next = 0; let enriched = 0; let failed = 0; let attempted = 0;
  const startedAt = Date.now();
  const missingText = [];
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
    while (next < selected.length) {
      if (Date.now() - startedAt >= maxDurationMs) break;
      const { item, index } = selected[next++];
      if(deps.shouldDefer?.(item))continue;
      attempted += 1;
      deps.onAttempt?.(item);
      const recordMissing = (source, reason) => {
        missingText.push({ index, source: source.source || '', title: source.title || '',
          url: source.url || '', reason });
        deps.onFailure?.(source, reason);
      };
      try {
        output[index] = await enrichArticle(item, { ...deps, requireOriginal, onFailure: recordMissing });
        if (output[index] !== item) enriched += 1;
      } catch (error) { failed += 1; recordMissing(item, `erro: ${error.message}`); console.warn(`[texto] ${item.source}: ${error.message}`); }
    }
  }));
  missingText.sort((left, right) => left.index - right.index);
  return { items: output, attempted, enriched, failed,
    missingText: missingText.map(({ index, ...entry }) => entry) };
}

export function classifyEnrichedItem(item, original) {
  const classification = classifyItem(item);
  const before = original === item ? classification : classifyItem(original);
  const categoryChanged = item.contentProvenance === 'pagina_original' &&
    classification.category !== 'GERAL' && classification.category !== before.category;
  return { ...item, classification, previewOnly: Boolean(item.previewOnly || categoryChanged || item.extractionDisagreement) };
}

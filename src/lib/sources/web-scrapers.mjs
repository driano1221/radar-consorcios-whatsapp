import { load } from 'cheerio';
import { fetchWithRetry } from '../http.mjs';
import { normalizeWhitespace } from '../text.mjs';
import { fetchPublicRoute } from './public-routes.mjs';
import { enrichArticle } from '../article-enrichment.mjs';
import { readAmmPages } from '../amm-pages.mjs';
import { fetchDirectGazette, sigpubDate } from './direct-gazettes.mjs';
import { fetchCigaOpenData } from './ciga-open-data.mjs';

const DEFAULT_USER_AGENT =
  'RadarConsorciosIPEA/0.3 (+pesquisa academica; https://github.com/driano1221/radar-consorcios-whatsapp)';

function parseBrazilianDate(value) {
  const match = String(value || '').match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/);
  if (!match) return null;
  const [, day, month, rawYear] = match;
  const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
  const date = new Date(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T12:00:00-03:00`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseAmmMtIndex(html, site, since) {
  const $ = load(html);
  const list = $('#publications-list');
  if (!list.length) throw new Error('AMM-MT: lista de publicações não encontrada');
  const items = list.find('a[href^="/publicacao/"]').map((_, element) => {
    const anchor = $(element);
    const title = normalizeWhitespace(anchor.find('.publication-title').text());
    const entity = normalizeWhitespace(anchor.find('.entity-title').text());
    const publishedAt = parseBrazilianDate(anchor.find('.date').text());
    return { kind: 'gazette', title, url: absoluteUrl(anchor.attr('href'), site.url),
      publishedAt, source: site.name, sourceUrl: site.url, stateCode: 'MT',
      summary: entity, rawText: entity };
  }).get().filter((item) => withinWindow(item, since) &&
    !/\b(?:RGF|RREO|cr[eé]dito (?:adicional|suplementar)|altera[cç][aã]o de fonte de recursos)\b/i.test(item.title));
  const next = list.parent().find('a').filter((_, el) => /próxima página/i.test($(el).text())).first().attr('href');
  return { items, nextUrl: next ? absoluteUrl(next, site.url) : null };
}

export function parseTcePrHome(html, site, since) {
  const $ = load(html);
  const cards = $('.home-latest-news__card');
  if (!cards.length) throw new Error('TCE-PR: manchetes da página inicial não encontradas');
  return cards.map((_, element) => {
    const card = $(element);
    return { kind: 'news', title: normalizeWhitespace(card.find('.home-latest-news__card-title').text()),
      url: absoluteUrl(card.attr('href'), site.url),
      publishedAt: parseBrazilianDate(card.find('time').attr('datetime') || card.find('time').text()),
      source: site.name, sourceUrl: site.url, stateCode: 'PR', summary: '', rawText: '' };
  }).get().filter((item) => withinWindow(item, since));
}

function absoluteUrl(value, baseUrl) {
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return '';
  }
}

function withinWindow(item, since) {
  return item.title && /^https?:\/\//i.test(item.url) && item.publishedAt && new Date(item.publishedAt) >= since && new Date(item.publishedAt) <= new Date();
}

export function parseTceSp(html, site, since) {
  const $ = load(html);
  const cards = $('.listagem-noticia');
  if (!cards.length) throw new Error('TCE-SP: listagem de notícias não encontrada');
  return cards.map((_, el) => {
    const card = $(el);
    const anchor = card.find('h2 a').first();
    const summary = normalizeWhitespace(card.children('.field--item').last().text());
    return { kind: 'news', title: normalizeWhitespace(anchor.text()),
      url: absoluteUrl(anchor.attr('href'), site.url), publishedAt: parseBrazilianDate(summary),
      source: site.name, sourceUrl: site.url, stateCode: 'SP', summary, rawText: summary };
  }).get().filter((item) => withinWindow(item, since));
}

export function parseCisamapi(html, site, since) {
  const $ = load(html);
  const cards = $('.news-post-txt');
  if (!cards.length) throw new Error('CISAMAPI: cards de notícias não encontrados');
  return cards.map((_, el) => {
    const a = $(el).find('h2 a').first();
    const date = a.attr('href')?.match(/\/(\d{2})-(\d{2})-(\d{4})\//);
    const title = normalizeWhitespace(a.text());
    return { kind: 'news', title, url: absoluteUrl(a.attr('href'), site.url),
      publishedAt: date ? parseBrazilianDate(`${date[1]}/${date[2]}/${date[3]}`) : null,
      source: site.name, sourceUrl: site.url, stateCode: 'MG', summary: '', rawText: '' };
  }).get().filter((item) => withinWindow(item, since));
}

// Conteúdo apenas da notícia, sem menus/rodapés que produziriam falsos positivos.
export async function enrichArticles(items, site, config, fetchImpl) {
  if (!site.articleSelector) return items;
  const enriched = [];
  for (const item of items.slice(0, site.maxArticles || 12)) {
    try {
      if (new URL(item.url).hostname !== new URL(site.url).hostname) throw new Error('Domínio inesperado');
      const r = await fetchWithRetry(item.url, { fetchImpl, timeoutMs: config.timeoutMs, retries: 0,
        ...(site.adapter === 'rncp' ? { redirect: 'error' } : {}) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const html = await responseText(r, site.encoding);
      if (site.adapter === 'rncp') {
        enriched.push(parseRncpArticle(html, item, site));
        continue;
      }
      const $ = load(html);
      const body = $(site.articleSelector).first().clone();
      body.find('script,style,nav,footer,form').remove();
      body.find('p,li,h1,h2,h3,h4,br').append(' ');
      const text = normalizeWhitespace(body.text());
      if (text.length < 80) throw new Error('Texto da notícia não encontrado');
      enriched.push({ ...item, summary: text.slice(0, 1800), rawText: text });
    } catch (error) {
      console.warn(`[artigo:${site.name}] ${error.message}`);
      enriched.push({ ...item, previewOnly: true, extractionError: error.message });
    }
  }
  return [...enriched, ...items.slice(site.maxArticles || 12).map(item => site.adapter === 'rncp'
    ? { ...item, previewOnly: true, extractionError: 'RNCP: íntegra adiada pelo limite da rodada' } : item)];
}

async function responseText(response, encoding) {
  const bytes = await response.arrayBuffer();
  const charset =
    encoding || /charset=([^;\s]+)/i.exec(response.headers.get('content-type') || '')?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export function parseRncp(html, site, since) {
  const $ = load(html);
  const cards = $('.post-item');
  if (!cards.length) throw new Error('cards .post-item nao encontrados');
  return cards
    .map((_, element) => {
      const card = $(element);
      const anchor = card.find('.entry-title a').first();
      const title = normalizeWhitespace(anchor.text());
      const summary = normalizeWhitespace(card.find('.post-excerpt').first().text());
      const url = absoluteUrl(anchor.attr('href'), 'https://www.rncp.org.br/');
      if (!/^https:\/\/www\.rncp\.org\.br\/noticia\/[^/]+\/\d+$/.test(url)) return null;
      return {
        kind: 'news',
        title,
        url,
        publishedAt: sigpubDate(normalizeWhitespace(card.find('.post-date.updated, .post-date').first().text())),
        source: site.name,
        sourceUrl: site.url,
        summary,
        rawText: summary,
        contentProvenance: 'resumo_listagem',
      };
    })
    .get()
    .filter((item) => item && withinWindow(item, since))
    .filter((item, index, rows) => rows.findIndex(row => row.url === item.url) === index);
}

export function parseRncpArticle(html, item, site) {
  const $ = load(html);
  const title = normalizeWhitespace($('h1').first().text());
  const wrapper = $('.the_content_wrapper').first();
  const publishedAt = sigpubDate(normalizeWhitespace(wrapper.children('p').first().text()));
  const body = wrapper.children('.big').first().clone();
  body.find('script,style,nav,footer,form,aside,title,iframe').remove();
  body.find('p,li,h2,h3,br').append(' ');
  const text = normalizeWhitespace(body.text());
  if (!title || title !== item.title || !publishedAt || publishedAt !== item.publishedAt || text.length < 100) {
    throw new Error('RNCP: título/data/corpo original não conferem com a listagem');
  }
  return { ...item, rawText: text, summary: text.slice(0, 1800), articleUrl: item.url,
    sourcePublishedAt: publishedAt, contentProvenance: 'pagina_original', articleReader: 'rncp_corpo_original',
    previewOnly: site.publish !== true };
}

export function parseCnm(html, site, since) {
  const $ = load(html);
  const page = $('#app').attr('data-page');
  if (!page) throw new Error('estrutura Inertia data-page nao encontrada');
  const parsed = JSON.parse(page);
  const rows = parsed?.props?.dados?.data;
  if (!Array.isArray(rows)) throw new Error('lista props.dados.data nao encontrada');

  return rows
    .filter((row) => typeof row.slug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.slug) && typeof row.titulo === 'string')
    .map((row) => ({
      kind: 'news',
      title: normalizeWhitespace(row.titulo),
      url: absoluteUrl(`/comunicacao/noticias/${row.slug}`, site.url),
      publishedAt: parseBrazilianDate(row.datetime),
      source: site.name,
      sourceUrl: site.url,
      summary: normalizeWhitespace(load(String(row.conteudo || '')).text()),
      // The index supplies truncated excerpts, never a complete article.
      rawText: '',
      contentProvenance: 'resumo_listagem',
    }))
    .filter((item) => withinWindow(item, since));
}

export function parseTceMg(html, site, since) {
  const $ = load(html);
  const items = [];
  const datedHeadings = $('h2:has(.data-noticia-internas)');
  if (!datedHeadings.length) throw new Error('manchetes datadas nao encontradas');
  datedHeadings.each((_, element) => {
    const heading = $(element);
    const anchor = heading.find('a[href*="/Noticia/"]').first();
    const date = parseBrazilianDate(heading.find('.data-noticia-internas').text());
    if (!anchor.length || !date) return;
    const title = normalizeWhitespace(anchor.text());
    const paragraph = heading.nextAll('p').first();
    const summary = normalizeWhitespace(paragraph.text());
    const item = {
      kind: 'news',
      title,
      url: absoluteUrl(anchor.attr('href'), site.url),
      publishedAt: date,
      source: site.name,
      sourceUrl: site.url,
      summary,
      rawText: summary,
    };
    if (withinWindow(item, since)) items.push(item);
  });
  return items;
}

export function parseDiarioMunicipalIndex(html, site, since) {
  const $ = load(html);
  const link = $('#downloadPdf').attr('href') || $('#urlPdf').attr('value');
  const publishedAt = parseBrazilianDate($('#ultima-edicao span').first().text());
  if (!link || !publishedAt) throw new Error('indice da ultima edicao nao encontrado');
  const item = {
    kind: 'gazette-index',
    title: `Edição oficial mais recente — ${site.name}`,
    url: absoluteUrl(link, site.url),
    publishedAt,
    source: site.name,
    sourceUrl: site.url,
    summary: 'Monitoramento do índice da edição. O PDF ainda não é analisado por este coletor.',
    rawText: '',
  };
  return withinWindow(item, since) ? [item] : [];
}

const PARSERS = {
  rncp: parseRncp,
  cnm: parseCnm,
  'tce-mg': parseTceMg,
  'tce-sp': parseTceSp,
  cisamapi: parseCisamapi,
  'diario-municipal-index': parseDiarioMunicipalIndex,
  'tce-pr-home': parseTcePrHome,
};

export function parseAmmMtPublication(html, item) {
  const $ = load(html);
  // Prefer the specific body even when article appears earlier in the DOM.
  const selector = ['#publication-text', '.publication-text', '[itemprop="articleBody"]', 'article']
    .find((candidate) => $(candidate).length);
  const body = $(selector || '#publication-text').first().clone();
  body.find('script,style,nav,footer,form,aside,.breadcrumb,.share-buttons').remove();
  body.find('a[href="#publication-title"]').remove();
  body.find('p,li,h1,h2,h3,h4,br').append(' ');
  const rawText = normalizeWhitespace(body.text());
  if (rawText.length < 50) throw new Error('Texto da publicação não encontrado');
  return { ...item, summary: rawText.slice(0, 1800), rawText,
    articleUrl: item.url, articleReader: 'amm_mt_corpo', contentProvenance: 'pagina_original' };
}

async function fetchAmmMt(site, since, config, fetchImpl) {
  const origin = new URL(site.url).origin;
  const searchUrl = new URL(site.url);
  searchUrl.searchParams.set('q', site.query || 'consórcio');
  let pageUrl = searchUrl.toString();
  const items = [];
  const visited = new Set();
  for (let page = 0; page < (site.maxPages || 2) && pageUrl; page += 1) {
    if (visited.has(pageUrl) || new URL(pageUrl).origin !== origin) break;
    visited.add(pageUrl);
    const response = await fetchWithRetry(pageUrl, { fetchImpl, timeoutMs: config.timeoutMs,
      retries: config.retries, headers: { 'user-agent': config.userAgent || DEFAULT_USER_AGENT } });
    if (!response.ok) throw new Error(`AMM-MT respondeu ${response.status}`);
    const parsed = parseAmmMtIndex(await responseText(response), site, since);
    items.push(...parsed.items);
    pageUrl = parsed.nextUrl;
  }
  const enriched = [];
  for (const item of items) {
    try {
      if (new URL(item.url).origin !== origin) throw new Error('Domínio inesperado');
      const response = await fetchWithRetry(item.url, { fetchImpl, timeoutMs: config.timeoutMs,
        retries: Math.min(1, config.retries ?? 1), headers: { 'user-agent': config.userAgent || DEFAULT_USER_AGENT } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const html = await responseText(response);
      const paged = await readAmmPages(html, item, { fetchImpl, timeoutMs: config.timeoutMs });
      enriched.push(paged || parseAmmMtPublication(html, item));
    } catch (error) {
      console.warn(`[artigo:${site.name}] ${item.url}: ${error.message}`);
      enriched.push({ ...item, previewOnly: true, extractionError: error.message });
    }
  }
  return enriched;
}

async function fetchSite(site, since, config, fetchImpl) {
  if (site.adapter === 'ciga-open-data') return fetchCigaOpenData(site, since, config, fetchImpl);
  if (site.adapter === 'sigpub') return fetchDirectGazette(site, since, config, fetchImpl);
  if (['semana7-rss', 'guanhaes-portaltp'].includes(site.adapter)) {
    return fetchPublicRoute(site, since, { ...config, timeoutMs: site.timeoutMs || config.timeoutMs,
      retries: site.retries ?? config.retries }, fetchImpl);
  }
  if (site.adapter === 'amm-mt') {
    const items = await fetchAmmMt(site, since, config, fetchImpl);
    return items.map((item) => ({ ...item, scraper: site.adapter,
      previewOnly: item.previewOnly || site.publish !== true }));
  }
  const parser = PARSERS[site.adapter];
  if (!parser) throw new Error(`adaptador desconhecido: ${site.adapter}`);
  const response = await fetchWithRetry(site.url, {
    fetchImpl,
    timeoutMs: site.timeoutMs || config.timeoutMs,
    retries: site.retries ?? config.retries,
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'user-agent': config.userAgent || DEFAULT_USER_AGENT,
    },
  });
  if (!response.ok) throw new Error(`${site.name} respondeu ${response.status}`);
  const html = await responseText(response, site.encoding);
  let items = parser(html, site, since);
  if (site.adapter === 'cnm') {
    const complete = [];
    for (const item of items.slice(0, site.maxArticles || 3)) {
      try {
        const failures = [];
        const read = await enrichArticle(item, { fetchImpl, onFailure: (_, reason) => failures.push(reason) });
        if (read.articleReader !== 'cnm_inertia_publica') throw new Error(failures.join('; ') || 'CNM: íntegra estruturada não comprovada');
        complete.push(read);
      } catch (error) {
        complete.push({ ...item, previewOnly: true, extractionError: error.message });
      }
    }
    items = [...complete, ...items.slice(site.maxArticles || 3).map(item => ({ ...item, previewOnly: true,
      extractionError: 'CNM: leitura integral adiada pelo limite da rodada' }))];
  } else items = await enrichArticles(items, site, config, fetchImpl);
  return items.map((item) => ({
    ...item,
    scraper: site.adapter,
    entityName: site.entityName,
    entityAlias: site.entityAlias,
    // A ativação é por fonte: assim um portal homologado pode publicar sem
    // liberar automaticamente todos os demais scrapers ainda em prévia.
    previewOnly: item.previewOnly || site.publish !== true,
  }));
}

export async function fetchWebScrapers(config, since, fetchImpl = fetch) {
  if (!config?.enabled || !config.sites?.length) {
    return { items: [], diagnostics: [], ok: true };
  }
  const activeSites = config.sites.filter((site) => site.enabled !== false);
  const settled = await Promise.allSettled(
    activeSites.map((site) => fetchSite(site, config.sinceFor?.(site.name) || since, config,
      config.httpAudit?.observe(site.name,fetchImpl) ?? fetchImpl)),
  );
  const items = [];
  const diagnostics = config.sites
    .filter((site) => site.enabled === false)
    .map((site) => ({
      name: site.name,
      adapter: site.adapter,
      status: 'disabled',
      itemCount: 0,
      message: site.fallback ? `cobertura alternativa: ${site.fallback}` : 'coletor desativado',
    }));
  const gazetteCursors = {};
  let successfulSites = 0;
  settled.forEach((result, index) => {
    const site = activeSites[index];
    if (result.status === 'fulfilled') {
      successfulSites += 1;
      const rows = Array.isArray(result.value) ? result.value : result.value.items;
      if (result.value.checkpoint) gazetteCursors[site.url] = result.value.checkpoint;
      items.push(...rows);
      diagnostics.push(result.value.diagnostic || {
        name: site.name,
        adapter: site.adapter,
        status: rows.some((item) => item.extractionError) ? 'degraded' : 'ok',
        ...(rows.some((item) => item.extractionError) ? { message: 'Falha ao extrair texto de uma ou mais notícias; itens mantidos em prévia' } : {}),
        itemCount: rows.length,
      });
      console.log(`[fonte:scraper:${site.name}] ${rows.length} item(ns)`);
    } else {
      diagnostics.push({
        name: site.name,
        adapter: site.adapter,
        status: 'error',
        itemCount: 0,
        message: result.reason.message,
      });
      console.warn(`[fonte:scraper:${site.name}] ${result.reason.message}`);
    }
  });
  return { items, diagnostics, gazetteCursors, ok: !activeSites.length || successfulSites > 0,
    degraded: successfulSites < activeSites.length || diagnostics.some(d => d.status === 'degraded'),
    limited: diagnostics.some(d => d.limited) && diagnostics.every(d =>
      ['ok', 'disabled'].includes(d.status) || (d.status === 'degraded' && d.limited === true)) };
}

export { parseBrazilianDate };

// Literature search: fetches candidate papers from Semantic Scholar and arXiv,
// removes duplicates, then asks the LLM to rank and summarize them.
//
// Source failures are reported back (sourceStatus) instead of silently
// returning fewer papers. If ranking fails, the real papers are still returned
// unranked, with ranking.ok = false so the UI can say so.

import { callLlmJson, isLlmConfigured } from './llm.js';

function log(tag, msg) {
  console.log(`[literature:${tag}] ${msg}`);
}

const DEFAULT_QUERY_COUNT = 3;
const DEFAULT_MAX_PER_QUERY = 12;
const DEFAULT_TOP_PAPERS = 36;
const MAX_RETURNED_PAPERS = 24;
// Semantic Scholar etiquette: keyed accounts start at 1 request/second, and
// the unauthenticated pool is shared, so requests are paced, retried with
// exponential backoff, and identical searches are cached for an hour.
const S2_MAX_RETRIES = 3;
const S2_BASE_BACKOFF_MS = 1000;
const S2_MIN_INTERVAL_MS = 1100;
const CACHE_TTL_MS = 60 * 60 * 1000;
const searchCache = new Map();
let lastS2RequestAt = 0;

function s2BaseUrl() {
  return (clean(process.env.S2_API_URL) || 'https://api.semanticscholar.org/graph/v1').replace(/\/$/, '');
}

function arxivBaseUrl() {
  return (clean(process.env.ARXIV_API_URL) || 'https://export.arxiv.org/api').replace(/\/$/, '');
}

function backoffScale() {
  const scale = Number(process.env.LLM_RETRY_SCALE);
  return Number.isFinite(scale) && scale >= 0 ? scale : 1;
}

async function cached(key, fn) {
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = await fn();
  if (!value.error) searchCache.set(key, { at: Date.now(), value });
  return value;
}

export function clearLiteratureCache() {
  searchCache.clear();
}

async function paceS2() {
  const wait = lastS2RequestAt + S2_MIN_INTERVAL_MS * backoffScale() - Date.now();
  if (wait > 0) await sleep(wait);
  lastS2RequestAt = Date.now();
}

export async function retrieveLiterature(payload = {}) {
  const topic = clean(payload.topic);
  if (!topic) throw new Error('Topic is required for literature retrieval.');

  const queryCount = clampNumber(payload.queryCount, 1, 5, DEFAULT_QUERY_COUNT);
  const maxPerQuery = clampNumber(payload.maxPerQuery, 10, 20, DEFAULT_MAX_PER_QUERY);
  const topPapers = clampNumber(payload.topPapers, 10, 80, DEFAULT_TOP_PAPERS);
  const enhanceWithAI = Boolean(payload.enhanceWithAI);
  log('retrieve', `topic="${topic}" | enhanceWithAI=${enhanceWithAI} | queryCount=${queryCount} | maxPerQuery=${maxPerQuery}`);

  const warnings = [];
  const { queries, enhanced, warning: queryWarning } = await buildQueries(topic, queryCount, enhanceWithAI);
  if (queryWarning) warnings.push(queryWarning);
  log('retrieve', `queries: ${queries.map((q) => `"${q}"`).join(' | ')}`);

  // arXiv tolerates parallel requests; Semantic Scholar's shared unauthenticated
  // limit does not, so its queries run one after another.
  const [arxivResults, s2Results] = await Promise.all([
    Promise.all(queries.map((query) => cached(`arxiv|${query}|${maxPerQuery}`, () => fetchArxiv(query, maxPerQuery)))),
    sequential(queries, (query) => cached(`s2|${query}|${maxPerQuery}`, () => fetchSemanticScholar(query, maxPerQuery)))
  ]);

  const sourceStatus = {
    semanticScholar: summarizeSource(s2Results),
    arxiv: summarizeSource(arxivResults)
  };
  if (!sourceStatus.semanticScholar.ok) {
    warnings.push(`Semantic Scholar: ${sourceStatus.semanticScholar.error}${clean(process.env.SEMANTIC_SCHOLAR_API_KEY) ? '' : ' Add SEMANTIC_SCHOLAR_API_KEY to .env for reliable access.'}`);
  }
  if (!sourceStatus.arxiv.ok) warnings.push(`arXiv: ${sourceStatus.arxiv.error}`);

  const rawPapers = [...s2Results, ...arxivResults].flatMap((result) => result.papers);
  const deduped = dedupePapers(rawPapers);
  log('retrieve', `fetched ${rawPapers.length} papers → ${deduped.length} unique | S2=${sourceStatus.semanticScholar.papers} arXiv=${sourceStatus.arxiv.papers}`);

  if (!deduped.length) {
    throw new Error(`No papers were found for "${topic}". ${warnings.join(' ')}`.trim());
  }

  const { papers, ranking } = await rankAndSummarizePapers({ topic, queries, papers: deduped.slice(0, topPapers) });
  if (!ranking.ok) warnings.push(`Ranking failed, so papers are shown unranked: ${ranking.error}`);

  return {
    topic,
    queriesEnhanced: enhanced,
    queries,
    papers,
    ranking,
    sourceStatus,
    sourceStats: { semanticScholar: sourceStatus.semanticScholar.papers, arxiv: sourceStatus.arxiv.papers },
    dedupeStats: { raw: rawPapers.length, unique: deduped.length },
    warnings
  };
}

async function sequential(items, fn) {
  const results = [];
  for (const item of items) results.push(await fn(item));
  return results;
}

function summarizeSource(results) {
  const papers = results.reduce((sum, result) => sum + result.papers.length, 0);
  const errors = [...new Set(results.map((result) => result.error).filter(Boolean))];
  // A source counts as failed only if every query failed.
  const ok = results.some((result) => !result.error);
  return {
    ok,
    papers,
    failedQueries: results.filter((result) => result.error).length,
    error: ok ? '' : errors.join('; ') || 'request failed'
  };
}

async function buildQueries(topic, count, enhanceWithAI) {
  if (!enhanceWithAI) {
    return { queries: deterministicQueries(topic, count), enhanced: false };
  }
  if (!isLlmConfigured()) {
    return { queries: deterministicQueries(topic, count), enhanced: false, warning: 'AI query rewriting is unavailable (model not configured); used basic queries.' };
  }

  try {
    const result = await callLlmJson({
      task: 'literature:rewrite-queries',
      systemPrompt: 'You rewrite broad research interests into high-quality academic literature search queries. Keep the meaning of the topic exactly; do not drift into neighbouring fields. Return strict JSON.',
      thinking: false,
      payload: {
        topic,
        constraints: [
          'Return short academic search queries (3 to 10 words each).',
          'The first query should be the topic itself, lightly cleaned up.',
          'Cover breadth and method diversity within the topic.',
          `Return exactly ${count} queries.`
        ],
        outputContract: { queries: ['query string'] }
      }
    });
    const queries = [...new Set((Array.isArray(result.queries) ? result.queries : []).map(clean).filter(Boolean))].slice(0, count);
    if (queries.length) return { queries, enhanced: true };
    return { queries: deterministicQueries(topic, count), enhanced: false, warning: 'AI query rewriting returned no queries; used basic queries.' };
  } catch (error) {
    log('buildQueries', `LLM query rewriting failed: ${error.message}`);
    return { queries: deterministicQueries(topic, count), enhanced: false, warning: `AI query rewriting failed (${error.message}); used basic queries.` };
  }
}

async function fetchSemanticScholar(query, limit) {
  const fields = ['paperId', 'title', 'abstract', 'url', 'venue', 'year', 'authors', 'externalIds', 'citationCount'].join(',');
  const url = `${s2BaseUrl()}/paper/search?query=${encodeURIComponent(query)}&limit=${limit}&fields=${encodeURIComponent(fields)}`;
  const headers = { Accept: 'application/json', 'User-Agent': 'proposal-workflow/1.0 (academic-literature-retrieval)' };
  const apiKey = clean(process.env.SEMANTIC_SCHOLAR_API_KEY);
  if (apiKey) headers['x-api-key'] = apiKey;

  let lastError = '';
  for (let attempt = 0; attempt <= S2_MAX_RETRIES; attempt += 1) {
    let retryAfterMs = null;
    await paceS2();
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
      if (response.ok) {
        const data = await response.json();
        const papers = (Array.isArray(data?.data) ? data.data : [])
          .map((paper) => normalizePaper({
            source: 'semantic-scholar',
            query,
            paperId: paper.paperId,
            doi: paper?.externalIds?.DOI,
            title: paper.title,
            abstract: paper.abstract,
            url: paper.url,
            venue: paper.venue,
            year: paper.year,
            citationCount: paper.citationCount,
            authors: Array.isArray(paper.authors) ? paper.authors.map((author) => clean(author.name)).filter(Boolean) : []
          }))
          .filter((paper) => paper.title);
        return { query, papers, error: '' };
      }
      lastError = response.status === 429 ? 'rate-limited (HTTP 429).'
        : (response.status === 401 || response.status === 403) && apiKey ? `API key was rejected (HTTP ${response.status}). Check SEMANTIC_SCHOLAR_API_KEY in .env.`
          : `HTTP ${response.status}.`;
      log('semanticScholar', `${response.status} for "${query}" (attempt ${attempt + 1}/${S2_MAX_RETRIES + 1})`);
      if (response.status !== 429 && response.status < 500) break; // client errors will not improve on retry
      const retryAfter = Number(response.headers.get('retry-after'));
      if (retryAfter > 0) retryAfterMs = retryAfter * 1000;
    } catch (error) {
      lastError = error?.name === 'TimeoutError' ? 'timed out.' : `network error (${error?.message || error}).`;
    }
    if (attempt < S2_MAX_RETRIES) {
      // Exponential backoff with jitter: ~1s, 2s, 4s (or the server's Retry-After).
      const delay = retryAfterMs ?? S2_BASE_BACKOFF_MS * 2 ** attempt + Math.floor(Math.random() * 500);
      await sleep(delay * backoffScale());
    }
  }
  return { query, papers: [], error: lastError };
}

async function fetchArxiv(query, limit) {
  const endpoint = `${arxivBaseUrl()}/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${limit}&sortBy=relevance&sortOrder=descending`;
  let xml;
  try {
    const response = await fetch(endpoint, { headers: { Accept: 'application/atom+xml' }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) return { query, papers: [], error: `HTTP ${response.status}.` };
    xml = await response.text();
  } catch (error) {
    return { query, papers: [], error: error?.name === 'TimeoutError' ? 'timed out.' : `network error (${error?.message || error}).` };
  }

  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((match) => match[1]);
  const papers = entries
    .map((entry) => {
      const id = clean(readTag(entry, 'id'));
      return normalizePaper({
        source: 'arxiv',
        query,
        paperId: id,
        doi: '',
        title: clean(decodeXml(readTag(entry, 'title'))),
        abstract: clean(decodeXml(readTag(entry, 'summary'))),
        url: id,
        venue: 'arXiv',
        year: Number(readTag(entry, 'published').slice(0, 4)) || '',
        citationCount: 0,
        authors: [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>\s*<\/author>/g)]
          .map((match) => clean(decodeXml(match[1])))
          .filter(Boolean)
      });
    })
    .filter((paper) => paper.title);
  return { query, papers, error: '' };
}

function dedupePapers(papers) {
  const map = new Map();

  papers.forEach((paper) => {
    const key = dedupeKey(paper);
    const current = map.get(key);

    if (!current) {
      map.set(key, { ...paper, queryHits: [paper.query] });
      return;
    }

    map.set(key, {
      ...current,
      abstract: pickLonger(current.abstract, paper.abstract),
      url: current.url || paper.url,
      venue: current.venue || paper.venue,
      year: current.year || paper.year,
      citationCount: Math.max(Number(current.citationCount || 0), Number(paper.citationCount || 0)),
      authors: current.authors.length ? current.authors : paper.authors,
      queryHits: [...new Set([...current.queryHits, paper.query])],
      source: current.source === paper.source ? current.source : 'mixed'
    });
  });

  return [...map.values()];
}

async function rankAndSummarizePapers({ topic, queries, papers }) {
  const unranked = () => papers
    .slice()
    .sort((a, b) => Number(b.citationCount || 0) - Number(a.citationCount || 0) || b.queryHits.length - a.queryHits.length)
    .slice(0, MAX_RETURNED_PAPERS)
    .map((paper) => ({ ...paper, relevanceScore: null, summary: '', whyRelevant: '' }));

  if (!isLlmConfigured()) {
    return { papers: unranked(), ranking: { ok: false, error: 'AI model is not configured.' } };
  }

  log('rank', `${papers.length} papers`);
  try {
    const result = await callLlmJson({
      task: 'literature:rank-papers',
      systemPrompt: 'You rank candidate papers for a research proposal and summarize each from its abstract only. Be terse. Return strict JSON.',
      thinking: false,
      temperature: 0.1,
      payload: {
        topic,
        queries,
        papers: papers.map((paper) => ({
          paperKey: dedupeKey(paper),
          title: paper.title,
          abstract: truncate(paper.abstract, 600),
          year: paper.year,
          citationCount: paper.citationCount
        })),
        outputContract: {
          ranked: [
            {
              paperKey: 'paperKey exactly as given',
              relevanceScore: '0-100 integer relevance to the topic',
              summary: 'one sentence, at most 25 words',
              whyRelevant: 'at most 15 words'
            }
          ]
        }
      }
    });

    const rankedMap = new Map(
      (Array.isArray(result.ranked) ? result.ranked : []).map((row) => [
        clean(row.paperKey),
        { relevanceScore: clampNumber(row.relevanceScore, 0, 100, null), summary: clean(row.summary), whyRelevant: clean(row.whyRelevant) }
      ])
    );
    if (!rankedMap.size) throw new Error('the model returned no rankings');

    const rankedPapers = papers
      .map((paper) => {
        const ranked = rankedMap.get(dedupeKey(paper));
        return { ...paper, relevanceScore: ranked?.relevanceScore ?? null, summary: ranked?.summary || '', whyRelevant: ranked?.whyRelevant || '' };
      })
      .sort((a, b) => Number(b.relevanceScore ?? -1) - Number(a.relevanceScore ?? -1))
      .slice(0, MAX_RETURNED_PAPERS);
    return { papers: rankedPapers, ranking: { ok: true, error: '' } };
  } catch (error) {
    log('rank', `ranking failed: ${error.message}`);
    return { papers: unranked(), ranking: { ok: false, error: error.message } };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


function normalizePaper(paper) {
    return {
        source: clean(paper.source) || 'unknown',
        query: clean(paper.query),
        paperId: clean(paper.paperId),
        doi: clean(paper.doi),
        title: clean(paper.title),
        abstract: clean(paper.abstract),
        url: clean(paper.url),
        venue: clean(paper.venue),
        year: paper.year || '',
        citationCount: Number(paper.citationCount || 0),
        authors: Array.isArray(paper.authors) ? paper.authors.map(clean).filter(Boolean).slice(0, 8) : []
    };
}

// Keyed by normalized title so the same paper found on both Semantic Scholar
// and arXiv (which use different IDs) collapses into one entry.
function dedupeKey(paper) {
    const title = normalizeTitle(paper.title);
    if (title) return `title:${title}`;
    if (paper.doi) return `doi:${paper.doi.toLowerCase()}`;
    return `pid:${clean(paper.paperId).toLowerCase()}`;
}

function normalizeTitle(title) {
    return clean(title)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

// Used when AI query rewriting is off. Suffixes are generic research words;
// avoid words like "review" that are also topics in some fields (e.g. "code review").
function deterministicQueries(topic, count) {
    const base = clean(topic);
    const candidates = [
        base,
        `${base} survey`,
        `${base} limitations challenges`,
        `${base} benchmark evaluation`,
        `${base} recent advances`
    ];

    return [...new Set(candidates.map(clean).filter(Boolean))].slice(0, count);
}


function pickLonger(a, b) {
    return clean(a).length >= clean(b).length ? clean(a) : clean(b);
}

function readTag(entry, tag) {
    const regex = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const match = entry.match(regex);
    return match ? match[1].trim() : '';
}

function decodeXml(value) {
    return String(value || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

function truncate(value, max) {
    const text = clean(value);
    if (text.length <= max) return text;
    return `${text.slice(0, max - 1).trimEnd()}…`;
}


function clampNumber(value, min, max, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(min, Math.min(max, Math.round(numeric)));
}



function clean(value) {
    return String(value || '').trim();
}
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  LiteratureConfig,
  LiteratureFetchResult,
  LiteraturePaperItem,
  LiteratureProviderId,
  LiteratureResolveDoiResult,
  LiteratureSearchResult,
  LiteratureTestProviderStatus,
  ProviderId,
} from '@theteam/shared';
import type { HarnessStore } from '../storage/workspace-store.js';

export type FetchLike = typeof fetch;

const REQUEST_TIMEOUT_MS = 16_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;
const MAX_PDF_BYTES = 80 * 1024 * 1024;
const USER_AGENT_BASE = 'TheTeam-Literature/1.0 (https://github.com/AronKenway/theteam)';

export function normalizeDoi(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/[.,;)\]]+$/, '')
    .trim();
}

export function normalizeArxivId(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .replace(/\.pdf$/i, '')
    .trim();
}

function reconstructOpenAlexAbstract(inverted?: Record<string, number[]> | null): string | undefined {
  if (!inverted || typeof inverted !== 'object') return undefined;
  let maxPos = -1;
  for (const positions of Object.values(inverted)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (typeof pos === 'number' && pos > maxPos) maxPos = pos;
    }
  }
  if (maxPos < 0 || maxPos > 20_000) return undefined;
  const words = new Array<string>(maxPos + 1);
  for (const [word, positions] of Object.entries(inverted)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (typeof pos === 'number' && pos >= 0 && pos <= maxPos) {
        words[pos] = word;
      }
    }
  }
  const text = words.filter(Boolean).join(' ').trim();
  return text || undefined;
}

function stripXmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function parseArxivAtom(xml: string): LiteraturePaperItem[] {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/gi) ?? [];
  const out: LiteraturePaperItem[] = [];
  for (const entry of entries) {
    const idMatch = entry.match(/<id>([\s\S]*?)<\/id>/i);
    const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/i);
    const summaryMatch = entry.match(/<summary>([\s\S]*?)<\/summary>/i);
    const pubMatch = entry.match(/<published>(\d{4})-/i);
    const doiMatch = entry.match(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i);
    const authorMatches = Array.from(entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi));

    const rawId = idMatch?.[1]?.trim() ?? '';
    const arxivId = normalizeArxivId(rawId);
    const title = decodeXmlEntities((titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim());
    if (!title) continue;
    const abstract = decodeXmlEntities((summaryMatch?.[1] ?? '').replace(/\s+/g, ' ').trim()) || undefined;
    const authors = authorMatches.map((m) => decodeXmlEntities(m[1].trim())).filter(Boolean);
    const year = pubMatch ? Number.parseInt(pubMatch[1], 10) : undefined;
    const doi = doiMatch?.[1] ? normalizeDoi(doiMatch[1]) : undefined;

    out.push({
      title,
      authors,
      year: Number.isFinite(year) ? year : undefined,
      venue: 'arXiv',
      doi,
      arxivId: arxivId || undefined,
      abstract,
      isOpenAccess: true,
      openAccessPdfUrl: arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined,
      landingUrl: arxivId ? `https://arxiv.org/abs/${arxivId}` : rawId || undefined,
      sources: ['arxiv'],
    });
  }
  return out;
}

export function buildBibtexFromPaper(paper: LiteraturePaperItem): string {
  const firstAuthor = (paper.authors[0] || 'unknown')
    .split(/\s+/)
    .pop()
    ?.replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase() || 'paper';
  const yearStr = paper.year ? String(paper.year) : 'nd';
  const titleWord =
    paper.title
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .find((w) => w.length >= 4 && !['with', 'from', 'that', 'this', 'using', 'based'].includes(w)) || 'work';
  const citeKey = `${firstAuthor}${yearStr}${titleWord}`;
  const esc = (s: string) => s.replace(/[{}]/g, '').trim();
  const fields: string[] = [
    `  title = {${esc(paper.title)}}`,
    `  author = {${paper.authors.map(esc).join(' and ') || 'Unknown'}}`,
  ];
  if (paper.year) fields.push(`  year = {${paper.year}}`);
  if (paper.venue) fields.push(`  journal = {${esc(paper.venue)}}`);
  if (paper.doi) fields.push(`  doi = {${paper.doi}}`);
  if (paper.arxivId) fields.push(`  eprint = {${paper.arxivId}}`, `  archivePrefix = {arXiv}`);
  if (paper.landingUrl) fields.push(`  url = {${paper.landingUrl}}`);
  return `@article{${citeKey},\n${fields.join(',\n')}\n}`;
}

function buildSafeFilenameSlug(paper: { year?: number; authors?: string[]; title?: string; doi?: string; arxivId?: string }): string {
  const parts: string[] = [];
  if (paper.year) parts.push(String(paper.year));
  const surname = (paper.authors?.[0] || '')
    .split(/\s+/)
    .pop()
    ?.replace(/[^a-zA-Z0-9_-]/g, '');
  if (surname) parts.push(surname);
  const titleSlug = (paper.title || paper.arxivId || paper.doi || 'paper')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  if (titleSlug) parts.push(titleSlug);
  return parts.join('_').replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]/g, '_').slice(0, 80) || 'paper';
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
    .slice(0, 120);
}

function mergePaper(existing: LiteraturePaperItem, incoming: LiteraturePaperItem): LiteraturePaperItem {
  const sources = Array.from(new Set([...existing.sources, ...incoming.sources]));
  return {
    title: existing.title.length >= incoming.title.length ? existing.title : incoming.title,
    authors: existing.authors.length >= incoming.authors.length ? existing.authors : incoming.authors,
    year: existing.year ?? incoming.year,
    venue: existing.venue || incoming.venue,
    doi: existing.doi || incoming.doi,
    arxivId: existing.arxivId || incoming.arxivId,
    abstract:
      (incoming.abstract?.length ?? 0) > (existing.abstract?.length ?? 0)
        ? incoming.abstract
        : existing.abstract,
    citationCount:
      existing.citationCount !== undefined && incoming.citationCount !== undefined
        ? Math.max(existing.citationCount, incoming.citationCount)
        : (existing.citationCount ?? incoming.citationCount),
    isOpenAccess: Boolean(existing.isOpenAccess || incoming.isOpenAccess),
    openAccessPdfUrl: existing.openAccessPdfUrl || incoming.openAccessPdfUrl,
    landingUrl: existing.landingUrl || incoming.landingUrl,
    sources,
  };
}

function extractJatsPlainText(xml: string): string {
  // Preserve section headings and paragraphs cleanly when converting Springer JATS XML -> Markdown
  return xml
    .replace(/<title[^>]*>([\s\S]*?)<\/title>/gi, (_, t) => `\n\n## ${stripXmlTags(t)}\n\n`)
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export class LiteratureService {
  private readonly store: HarnessStore;
  private readonly fetchFn: FetchLike;

  constructor(store: HarnessStore, fetchFn: FetchLike = fetch) {
    this.store = store;
    this.fetchFn = fetchFn;
  }

  getConfig(): LiteratureConfig {
    return this.store.getLiteratureConfig();
  }

  private buildUserAgent(email?: string): string {
    return email ? `${USER_AGENT_BASE} (mailto:${email})` : USER_AGENT_BASE;
  }

  private async fetchJson<T>(
    url: string,
    headers: Record<string, string> = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<{ ok: boolean; status: number; data?: T; text?: string }> {
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, text };
    }
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) as T, text };
    } catch {
      return { ok: false, status: res.status, text };
    }
  }

  private async searchOpenAlex(
    query: string,
    limit: number,
    yearFrom?: number,
    yearTo?: number,
    openAccessOnly?: boolean,
  ): Promise<LiteraturePaperItem[]> {
    const cfg = this.store.getLiteratureConfig();
    const secrets = this.store.getLiteratureSecrets();
    const params = new URLSearchParams({
      search: query,
      'per-page': String(Math.min(25, Math.max(1, limit))),
      select:
        'title,publication_year,doi,authorships,primary_location,cited_by_count,open_access,abstract_inverted_index,ids',
    });
    const filters: string[] = [];
    if (yearFrom) filters.push(`from_publication_date:${yearFrom}-01-01`);
    if (yearTo) filters.push(`to_publication_date:${yearTo}-12-31`);
    if (openAccessOnly) filters.push('is_oa:true');
    if (filters.length > 0) params.set('filter', filters.join(','));
    if (cfg.contactEmail) params.set('mailto', cfg.contactEmail);
    if (secrets.openAlexApiKey) params.set('api_key', secrets.openAlexApiKey);

    const res = await this.fetchJson<{ results?: Array<Record<string, unknown>> }>(
      `https://api.openalex.org/works?${params.toString()}`,
      { 'User-Agent': this.buildUserAgent(cfg.contactEmail) },
    );
    if (!res.ok || !Array.isArray(res.data?.results)) {
      throw new Error(`OpenAlex HTTP ${res.status}`);
    }

    const items: LiteraturePaperItem[] = [];
    for (const w of res.data.results) {
      const title = typeof w.title === 'string' ? w.title.trim() : '';
      if (!title) continue;
      const authorships = Array.isArray(w.authorships) ? w.authorships : [];
      const authors = authorships
        .map((a) => {
          const authorObj = (a as { author?: { display_name?: string } })?.author;
          return typeof authorObj?.display_name === 'string' ? authorObj.display_name.trim() : '';
        })
        .filter(Boolean)
        .slice(0, 12);
      const doi = typeof w.doi === 'string' && w.doi ? normalizeDoi(w.doi) : undefined;
      const oa = (w.open_access ?? {}) as { is_oa?: boolean; oa_url?: string };
      const primary = (w.primary_location ?? {}) as {
        landing_page_url?: string;
        pdf_url?: string;
        source?: { display_name?: string };
      };
      const oaPdf =
        (typeof primary.pdf_url === 'string' && primary.pdf_url) ||
        (typeof oa.oa_url === 'string' && /\.pdf(?:$|\?)/i.test(oa.oa_url) ? oa.oa_url : undefined);
      const abstract = reconstructOpenAlexAbstract(
        w.abstract_inverted_index as Record<string, number[]> | undefined,
      );
      items.push({
        title,
        authors,
        year: typeof w.publication_year === 'number' ? w.publication_year : undefined,
        venue: typeof primary.source?.display_name === 'string' ? primary.source.display_name : undefined,
        doi,
        abstract: abstract?.slice(0, 1600),
        citationCount: typeof w.cited_by_count === 'number' ? w.cited_by_count : undefined,
        isOpenAccess: Boolean(oa.is_oa),
        openAccessPdfUrl: oaPdf,
        landingUrl: primary.landing_page_url || (doi ? `https://doi.org/${doi}` : undefined),
        sources: ['openalex'],
      });
    }
    return items;
  }

  private async searchCrossref(
    query: string,
    limit: number,
    yearFrom?: number,
    yearTo?: number,
  ): Promise<LiteraturePaperItem[]> {
    const cfg = this.store.getLiteratureConfig();
    const params = new URLSearchParams({
      query,
      rows: String(Math.min(20, Math.max(1, limit))),
      select: 'DOI,title,author,published-print,published-online,created,container-title,is-referenced-by-count,abstract,URL',
    });
    const filters: string[] = [];
    if (yearFrom) filters.push(`from-pub-date:${yearFrom}`);
    if (yearTo) filters.push(`until-pub-date:${yearTo}`);
    if (filters.length > 0) params.set('filter', filters.join(','));
    if (cfg.contactEmail) params.set('mailto', cfg.contactEmail);

    const res = await this.fetchJson<{ message?: { items?: Array<Record<string, unknown>> } }>(
      `https://api.crossref.org/works?${params.toString()}`,
      { 'User-Agent': this.buildUserAgent(cfg.contactEmail) },
    );
    if (!res.ok || !Array.isArray(res.data?.message?.items)) {
      throw new Error(`Crossref HTTP ${res.status}`);
    }
    return res.data.message.items
      .map((item) => this.mapCrossrefWork(item))
      .filter((x): x is LiteraturePaperItem => Boolean(x));
  }

  private mapCrossrefWork(item: Record<string, unknown>): LiteraturePaperItem | null {
    const rawTitle = Array.isArray(item.title) ? item.title[0] : item.title;
    const title = typeof rawTitle === 'string' ? stripXmlTags(rawTitle) : '';
    if (!title) return null;
    const rawAuthors = Array.isArray(item.author) ? item.author : [];
    const authors = rawAuthors
      .map((a) => {
        const rec = a as { given?: string; family?: string; name?: string };
        if (rec.name) return rec.name.trim();
        return [rec.given, rec.family].filter(Boolean).join(' ').trim();
      })
      .filter(Boolean)
      .slice(0, 12);
    const extractYear = (obj: unknown): number | undefined => {
      const parts = (obj as { 'date-parts'?: number[][] })?.['date-parts'];
      const y = parts?.[0]?.[0];
      return typeof y === 'number' && y > 1800 ? y : undefined;
    };
    const year =
      extractYear(item['published-print']) ??
      extractYear(item['published-online']) ??
      extractYear(item.created);
    const venueArr = Array.isArray(item['container-title']) ? item['container-title'] : [];
    const venue = typeof venueArr[0] === 'string' ? venueArr[0].trim() : undefined;
    const doi = typeof item.DOI === 'string' && item.DOI ? normalizeDoi(item.DOI) : undefined;
    const abstract =
      typeof item.abstract === 'string' && item.abstract.trim()
        ? stripXmlTags(item.abstract).slice(0, 1600)
        : undefined;
    return {
      title,
      authors,
      year,
      venue,
      doi,
      abstract,
      citationCount:
        typeof item['is-referenced-by-count'] === 'number' ? item['is-referenced-by-count'] : undefined,
      landingUrl: typeof item.URL === 'string' ? item.URL : doi ? `https://doi.org/${doi}` : undefined,
      sources: ['crossref'],
    };
  }

  private async searchSemanticScholar(
    query: string,
    limit: number,
    yearFrom?: number,
    yearTo?: number,
    openAccessOnly?: boolean,
  ): Promise<LiteraturePaperItem[]> {
    const secrets = this.store.getLiteratureSecrets();
    const params = new URLSearchParams({
      query,
      limit: String(Math.min(20, Math.max(1, limit))),
      fields: 'title,authors,year,venue,externalIds,abstract,citationCount,isOpenAccess,openAccessPdf,url',
    });
    if (yearFrom || yearTo) {
      params.set('year', `${yearFrom ?? ''}-${yearTo ?? ''}`);
    }
    if (openAccessOnly) {
      params.set('openAccessPdf', '');
    }
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT_BASE };
    if (secrets.semanticScholarApiKey) {
      headers['x-api-key'] = secrets.semanticScholarApiKey;
    }

    const res = await this.fetchJson<{ data?: Array<Record<string, unknown>> }>(
      `https://api.semanticscholar.org/graph/v1/paper/search?${params.toString()}`,
      headers,
    );
    if (!res.ok || !Array.isArray(res.data?.data)) {
      throw new Error(`Semantic Scholar HTTP ${res.status}`);
    }

    const out: LiteraturePaperItem[] = [];
    for (const p of res.data.data) {
      const title = typeof p.title === 'string' ? p.title.trim() : '';
      if (!title) continue;
      const authors = Array.isArray(p.authors)
        ? p.authors
            .map((a) => (typeof (a as { name?: string })?.name === 'string' ? (a as { name: string }).name.trim() : ''))
            .filter(Boolean)
            .slice(0, 12)
        : [];
      const ext = (p.externalIds ?? {}) as { DOI?: string; ArXiv?: string };
      const oaPdf = (p.openAccessPdf as { url?: string } | null)?.url;
      const doi = typeof ext.DOI === 'string' && ext.DOI ? normalizeDoi(ext.DOI) : undefined;
      const arxivId = typeof ext.ArXiv === 'string' && ext.ArXiv ? normalizeArxivId(ext.ArXiv) : undefined;
      out.push({
        title,
        authors,
        year: typeof p.year === 'number' ? p.year : undefined,
        venue: typeof p.venue === 'string' && p.venue.trim() ? p.venue.trim() : undefined,
        doi,
        arxivId,
        abstract: typeof p.abstract === 'string' && p.abstract.trim() ? p.abstract.trim().slice(0, 1600) : undefined,
        citationCount: typeof p.citationCount === 'number' ? p.citationCount : undefined,
        isOpenAccess: Boolean(p.isOpenAccess || oaPdf || arxivId),
        openAccessPdfUrl: oaPdf || (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined),
        landingUrl: typeof p.url === 'string' ? p.url : doi ? `https://doi.org/${doi}` : undefined,
        sources: ['semantic-scholar'],
      });
    }
    return out;
  }

  private async searchArxiv(query: string, limit: number): Promise<LiteraturePaperItem[]> {
    const params = new URLSearchParams({
      search_query: `all:${query}`,
      start: '0',
      max_results: String(Math.min(15, Math.max(1, limit))),
      sortBy: 'relevance',
      sortOrder: 'descending',
    });
    const res = await this.fetchFn(`https://export.arxiv.org/api/query?${params.toString()}`, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT_BASE },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
    const xml = await res.text();
    return parseArxivAtom(xml);
  }

  private async searchElsevier(query: string, limit: number): Promise<LiteraturePaperItem[]> {
    const secrets = this.store.getLiteratureSecrets();
    if (!secrets.elsevierApiKey) return [];
    const params = new URLSearchParams({
      query,
      count: String(Math.min(20, Math.max(1, limit))),
    });
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-ELS-APIKey': secrets.elsevierApiKey,
      'User-Agent': USER_AGENT_BASE,
    };
    if (secrets.elsevierInstToken) {
      headers['X-ELS-Insttoken'] = secrets.elsevierInstToken;
    }
    const res = await this.fetchJson<{
      'search-results'?: { entry?: Array<Record<string, unknown>> };
    }>(`https://api.elsevier.com/content/search/sciencedirect?${params.toString()}`, headers);
    if (!res.ok || !Array.isArray(res.data?.['search-results']?.entry)) {
      throw new Error(`Elsevier ScienceDirect HTTP ${res.status}`);
    }

    const items: LiteraturePaperItem[] = [];
    for (const e of res.data['search-results'].entry) {
      const title = typeof e['dc:title'] === 'string' ? e['dc:title'].trim() : '';
      if (!title) continue;
      const doi = typeof e['prism:doi'] === 'string' ? normalizeDoi(e['prism:doi']) : undefined;
      const coverDate = typeof e['prism:coverDate'] === 'string' ? e['prism:coverDate'] : '';
      const year = /^\d{4}/.test(coverDate) ? Number.parseInt(coverDate.slice(0, 4), 10) : undefined;
      const venue = typeof e['prism:publicationName'] === 'string' ? e['prism:publicationName'].trim() : undefined;
      const rawAuthors = (e.authors as { author?: Array<{ $?: string } | string> } | undefined)?.author;
      const authors: string[] = [];
      if (Array.isArray(rawAuthors)) {
        for (const a of rawAuthors) {
          const name = typeof a === 'string' ? a : typeof a?.$ === 'string' ? a.$ : '';
          if (name.trim()) authors.push(name.trim());
        }
      } else if (typeof e['dc:creator'] === 'string' && e['dc:creator'].trim()) {
        authors.push(e['dc:creator'].trim());
      }
      const isOa = e.openaccess === true || e.openaccess === '1' || e.openaccess === 1;
      items.push({
        title,
        authors: authors.slice(0, 12),
        year,
        venue,
        doi,
        isOpenAccess: isOa,
        landingUrl: doi ? `https://doi.org/${doi}` : undefined,
        sources: ['elsevier'],
      });
    }
    return items;
  }

  private async searchSpringer(query: string, limit: number): Promise<LiteraturePaperItem[]> {
    const secrets = this.store.getLiteratureSecrets();
    if (!secrets.springerApiKey) return [];
    const params = new URLSearchParams({
      q: query,
      p: String(Math.min(20, Math.max(1, limit))),
      api_key: secrets.springerApiKey,
    });
    const res = await this.fetchJson<{ records?: Array<Record<string, unknown>> }>(
      `https://api.springernature.com/meta/v2/json?${params.toString()}`,
      { 'User-Agent': USER_AGENT_BASE },
    );
    if (!res.ok || !Array.isArray(res.data?.records)) {
      throw new Error(`Springer Nature HTTP ${res.status}`);
    }
    const items: LiteraturePaperItem[] = [];
    for (const r of res.data.records) {
      const title = typeof r.title === 'string' ? r.title.trim() : '';
      if (!title) continue;
      const creators = Array.isArray(r.creators) ? r.creators : [];
      const authors = creators
        .map((c) => (typeof (c as { creator?: string })?.creator === 'string' ? (c as { creator: string }).creator.trim() : ''))
        .filter(Boolean)
        .slice(0, 12);
      const doi = typeof r.doi === 'string' && r.doi ? normalizeDoi(r.doi) : undefined;
      const pubDate = typeof r.publicationDate === 'string' ? r.publicationDate : '';
      const year = /^\d{4}/.test(pubDate) ? Number.parseInt(pubDate.slice(0, 4), 10) : undefined;
      const isOa = String(r.openaccess ?? '').toLowerCase() === 'true';
      const urls = Array.isArray(r.url) ? (r.url as Array<{ format?: string; value?: string }>) : [];
      const pdfUrl = urls.find((u) => u.format === 'pdf')?.value;
      const htmlUrl = urls.find((u) => u.format === 'html')?.value ?? urls[0]?.value;
      items.push({
        title,
        authors,
        year,
        venue: typeof r.publicationName === 'string' ? r.publicationName.trim() : undefined,
        doi,
        abstract: typeof r.abstract === 'string' && r.abstract.trim() ? stripXmlTags(r.abstract).slice(0, 1600) : undefined,
        isOpenAccess: isOa,
        openAccessPdfUrl: isOa ? pdfUrl : undefined,
        landingUrl: htmlUrl || (doi ? `https://doi.org/${doi}` : undefined),
        sources: ['springer'],
      });
    }
    return items;
  }

  private async searchIeee(
    query: string,
    limit: number,
    yearFrom?: number,
    yearTo?: number,
  ): Promise<LiteraturePaperItem[]> {
    const secrets = this.store.getLiteratureSecrets();
    if (!secrets.ieeeApiKey) return [];
    const params = new URLSearchParams({
      apikey: secrets.ieeeApiKey,
      querytext: query,
      max_records: String(Math.min(20, Math.max(1, limit))),
    });
    if (yearFrom) params.set('start_year', String(yearFrom));
    if (yearTo) params.set('end_year', String(yearTo));

    const res = await this.fetchJson<{ articles?: Array<Record<string, unknown>> }>(
      `https://ieeexploreapi.ieee.org/api/v1/search/articles?${params.toString()}`,
      { 'User-Agent': USER_AGENT_BASE },
    );
    if (!res.ok || !Array.isArray(res.data?.articles)) {
      if (res.status === 403 && /Developer Inactive/i.test(res.text ?? '')) {
        throw new Error('IEEE Key 尚在审核激活中（Developer Inactive），通常 1~2 个工作日通过邮件通知后自动生效');
      }
      throw new Error(`IEEE Xplore HTTP ${res.status}`);
    }
    const items: LiteraturePaperItem[] = [];
    for (const a of res.data.articles) {
      const title = typeof a.title === 'string' ? a.title.trim() : '';
      if (!title) continue;
      const authList = ((a.authors as { authors?: Array<{ full_name?: string }> })?.authors ?? [])
        .map((x) => x.full_name?.trim() || '')
        .filter(Boolean)
        .slice(0, 12);
      const doi = typeof a.doi === 'string' && a.doi ? normalizeDoi(a.doi) : undefined;
      const isOa = String(a.access_type ?? '').toUpperCase() === 'OPEN_ACCESS';
      items.push({
        title,
        authors: authList,
        year: typeof a.publication_year === 'number' ? a.publication_year : undefined,
        venue: typeof a.publication_title === 'string' ? a.publication_title.trim() : undefined,
        doi,
        abstract: typeof a.abstract === 'string' && a.abstract.trim() ? a.abstract.trim().slice(0, 1600) : undefined,
        citationCount: typeof a.citing_paper_count === 'number' ? a.citing_paper_count : undefined,
        isOpenAccess: isOa,
        openAccessPdfUrl: isOa && typeof a.pdf_url === 'string' ? a.pdf_url : undefined,
        landingUrl: typeof a.html_url === 'string' ? a.html_url : doi ? `https://doi.org/${doi}` : undefined,
        sources: ['ieee'],
      });
    }
    return items;
  }

  async search(input: {
    query: string;
    limit?: number;
    yearFrom?: number;
    yearTo?: number;
    providers?: LiteratureProviderId[];
    openAccessOnly?: boolean;
    preferNonOa?: boolean;
  }): Promise<LiteratureSearchResult> {
    const query = input.query.trim();
    if (!query) throw new Error('文献检索关键词不能为空');
    const limit = Math.min(25, Math.max(1, Math.round(input.limit ?? 10)));
    const cfg = this.store.getLiteratureConfig();
    const secrets = this.store.getLiteratureSecrets();
    const preferNonOa = input.openAccessOnly ? false : (input.preferNonOa ?? cfg.preferNonOa);

    let providers: LiteratureProviderId[];
    if (input.providers && input.providers.length > 0) {
      providers = Array.from(new Set(input.providers));
    } else {
      providers = ['openalex', 'crossref', 'arxiv'];
      if (secrets.semanticScholarApiKey) providers.push('semantic-scholar');
      if (secrets.elsevierApiKey) providers.push('elsevier');
      if (secrets.springerApiKey) providers.push('springer');
      if (secrets.ieeeApiKey) providers.push('ieee');
    }

    const warnings: string[] = [];
    const tasks = providers.map(async (p): Promise<{ provider: LiteratureProviderId; items: LiteraturePaperItem[] }> => {
      try {
        let items: LiteraturePaperItem[] = [];
        switch (p) {
          case 'openalex':
            items = await this.searchOpenAlex(query, limit, input.yearFrom, input.yearTo, input.openAccessOnly);
            break;
          case 'crossref':
            items = await this.searchCrossref(query, limit, input.yearFrom, input.yearTo);
            break;
          case 'semantic-scholar':
            items = await this.searchSemanticScholar(query, limit, input.yearFrom, input.yearTo, input.openAccessOnly);
            break;
          case 'arxiv':
            items = await this.searchArxiv(query, Math.min(limit, 10));
            break;
          case 'elsevier':
            if (!secrets.elsevierApiKey) {
              warnings.push('Elsevier 未配置 API Key，已跳过');
            } else {
              items = await this.searchElsevier(query, limit);
            }
            break;
          case 'springer':
            if (!secrets.springerApiKey) {
              warnings.push('Springer Nature 未配置 API Key，已跳过');
            } else {
              items = await this.searchSpringer(query, limit);
            }
            break;
          case 'ieee':
            if (!secrets.ieeeApiKey) {
              warnings.push('IEEE Xplore 未配置 API Key，已跳过');
            } else {
              items = await this.searchIeee(query, limit, input.yearFrom, input.yearTo);
            }
            break;
          default:
            break;
        }
        return { provider: p, items };
      } catch (err) {
        warnings.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
        return { provider: p, items: [] };
      }
    });

    const settled = await Promise.all(tasks);
    const byDoi = new Map<string, LiteraturePaperItem>();
    const byTitle = new Map<string, LiteraturePaperItem>();
    const mergedList: LiteraturePaperItem[] = [];

    for (const batch of settled) {
      for (const rawItem of batch.items) {
        if (input.yearFrom && rawItem.year && rawItem.year < input.yearFrom) continue;
        if (input.yearTo && rawItem.year && rawItem.year > input.yearTo) continue;
        if (input.openAccessOnly && !rawItem.isOpenAccess && !rawItem.openAccessPdfUrl) continue;

        const doiKey = rawItem.doi?.toLowerCase();
        const titleKey = normalizeTitleKey(rawItem.title);
        const existing = (doiKey ? byDoi.get(doiKey) : undefined) ?? (titleKey ? byTitle.get(titleKey) : undefined);

        if (existing) {
          const updated = mergePaper(existing, rawItem);
          const idx = mergedList.indexOf(existing);
          if (idx !== -1) mergedList[idx] = updated;
          if (updated.doi) byDoi.set(updated.doi.toLowerCase(), updated);
          if (titleKey) byTitle.set(titleKey, updated);
        } else {
          mergedList.push(rawItem);
          if (doiKey) byDoi.set(doiKey, rawItem);
          if (titleKey) byTitle.set(titleKey, rawItem);
        }
      }
    }

    // Rank: multi-source corroboration + DOI + citations + user OA/non-OA preference
    mergedList.sort((a, b) => {
      const score = (p: LiteraturePaperItem) => {
        const base =
          p.sources.length * 10 +
          (p.doi ? 5 : 0) +
          Math.min(12, Math.log10(1 + (p.citationCount ?? 0)) * 3);
        if (preferNonOa) {
          const isPreprintOnly = Boolean(p.arxivId && !p.doi);
          const isTraditionalNonOa = Boolean(p.doi && !p.isOpenAccess && !p.arxivId);
          return (
            base +
            (isTraditionalNonOa ? 10 : 0) -
            (p.isOpenAccess ? 4 : 0) -
            (isPreprintOnly ? 6 : 0)
          );
        }
        return base + (p.openAccessPdfUrl ? 3 : 0);
      };
      return score(b) - score(a);
    });

    return {
      query,
      totalFound: mergedList.length,
      providersQueried: providers,
      warnings: warnings.length > 0 ? warnings : undefined,
      papers: mergedList.slice(0, limit),
    };
  }

  private async lookupUnpaywall(doi: string): Promise<{ isOa: boolean; pdfUrl?: string; landingUrl?: string } | null> {
    const cfg = this.store.getLiteratureConfig();
    const email = cfg.contactEmail || 'theteam-research@example.org';
    const res = await this.fetchJson<{
      is_oa?: boolean;
      best_oa_location?: { url_for_pdf?: string; url_for_landing_page?: string; url?: string };
      oa_locations?: Array<{ url_for_pdf?: string }>;
    }>(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(email)}`, {
      'User-Agent': this.buildUserAgent(cfg.contactEmail),
    });
    if (!res.ok || !res.data) return null;
    const pdfUrl =
      res.data.best_oa_location?.url_for_pdf ||
      res.data.oa_locations?.find((l) => l.url_for_pdf)?.url_for_pdf ||
      undefined;
    return {
      isOa: Boolean(res.data.is_oa),
      pdfUrl,
      landingUrl: res.data.best_oa_location?.url_for_landing_page || res.data.best_oa_location?.url,
    };
  }

  async resolveDoi(rawDoi: string): Promise<LiteratureResolveDoiResult> {
    const doi = normalizeDoi(rawDoi);
    if (!doi) throw new Error('DOI 不能为空');
    const cfg = this.store.getLiteratureConfig();
    const secrets = this.store.getLiteratureSecrets();
    const warnings: string[] = [];

    const [crRes, oaRes, upwRes] = await Promise.all([
      this.fetchJson<{ message?: Record<string, unknown> }>(
        `https://api.crossref.org/works/${encodeURIComponent(doi)}${cfg.contactEmail ? `?mailto=${encodeURIComponent(cfg.contactEmail)}` : ''}`,
        { 'User-Agent': this.buildUserAgent(cfg.contactEmail) },
      ).catch((e) => {
        warnings.push(`Crossref: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }),
      this.fetchJson<Record<string, unknown>>(
        `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}${cfg.contactEmail ? `?mailto=${encodeURIComponent(cfg.contactEmail)}` : ''}${secrets.openAlexApiKey ? `${cfg.contactEmail ? '&' : '?'}api_key=${encodeURIComponent(secrets.openAlexApiKey)}` : ''}`,
        { 'User-Agent': this.buildUserAgent(cfg.contactEmail) },
      ).catch(() => null),
      this.lookupUnpaywall(doi).catch(() => null),
    ]);

    let paper: LiteraturePaperItem | undefined;
    if (crRes?.ok && crRes.data?.message) {
      paper = this.mapCrossrefWork(crRes.data.message) ?? undefined;
    }

    if (oaRes?.ok && oaRes.data && typeof oaRes.data.title === 'string') {
      const w = oaRes.data;
      const authorships = Array.isArray(w.authorships) ? w.authorships : [];
      const oa = (w.open_access ?? {}) as { is_oa?: boolean; oa_url?: string };
      const primary = (w.primary_location ?? {}) as {
        landing_page_url?: string;
        pdf_url?: string;
        source?: { display_name?: string };
      };
      const ids = (w.ids ?? {}) as { arxiv?: string };
      const arxivId = typeof ids.arxiv === 'string' ? normalizeArxivId(ids.arxiv) : undefined;
      const oaTitle = typeof w.title === 'string' ? w.title.trim() : '';
      const oaPaper: LiteraturePaperItem = {
        title: oaTitle,
        authors: authorships
          .map((a) => (a as { author?: { display_name?: string } })?.author?.display_name?.trim() || '')
          .filter(Boolean)
          .slice(0, 12),
        year: typeof w.publication_year === 'number' ? w.publication_year : undefined,
        venue: typeof primary.source?.display_name === 'string' ? primary.source.display_name : undefined,
        doi,
        arxivId,
        abstract: reconstructOpenAlexAbstract(w.abstract_inverted_index as Record<string, number[]> | undefined)?.slice(
          0,
          2000,
        ),
        citationCount: typeof w.cited_by_count === 'number' ? w.cited_by_count : undefined,
        isOpenAccess: Boolean(oa.is_oa),
        openAccessPdfUrl:
          primary.pdf_url ||
          (arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined) ||
          (typeof oa.oa_url === 'string' && /\.pdf(?:$|\?)/i.test(oa.oa_url) ? oa.oa_url : undefined),
        landingUrl: primary.landing_page_url || `https://doi.org/${doi}`,
        sources: ['openalex'],
      };
      paper = paper ? mergePaper(paper, oaPaper) : oaPaper;
    }

    if (paper && upwRes) {
      paper = {
        ...paper,
        isOpenAccess: Boolean(paper.isOpenAccess || upwRes.isOa),
        openAccessPdfUrl: paper.openAccessPdfUrl || upwRes.pdfUrl,
        landingUrl: paper.landingUrl || upwRes.landingUrl || `https://doi.org/${doi}`,
        sources: upwRes.isOa ? Array.from(new Set([...paper.sources, 'unpaywall'])) : paper.sources,
      };
    }

    if (!paper) {
      return {
        doi,
        found: false,
        fullTextEligibleVia: 'none',
        customPortals: cfg.customPortals.length > 0 ? cfg.customPortals : undefined,
        warnings: warnings.length > 0 ? warnings : ['未在 Crossref / OpenAlex 中检索到该 DOI，请核对拼写'],
      };
    }

    let eligible: LiteratureResolveDoiResult['fullTextEligibleVia'] = 'none';
    if (paper.arxivId) {
      eligible = 'arxiv-pdf';
    } else if (paper.openAccessPdfUrl) {
      eligible = 'oa-pdf';
    } else if (/^10\.1016\//i.test(doi) && secrets.elsevierApiKey) {
      eligible = 'elsevier-api';
    } else if (/^10\.(1007|1038)\//i.test(doi) && (secrets.springerOpenAccessApiKey || secrets.springerApiKey)) {
      eligible = 'springer-oa-api';
    }

    return {
      doi,
      found: true,
      paper,
      bibtex: buildBibtexFromPaper(paper),
      fullTextEligibleVia: eligible,
      customPortals: cfg.customPortals.length > 0 ? cfg.customPortals : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  private resolveSafeDestDir(workspaceRoot: string, subdir?: string): { absDir: string; relDir: string } {
    const cfg = this.store.getLiteratureConfig();
    const rawRel = (subdir?.trim() || cfg.downloadSubdir || 'literature')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/^workspace\//, '');
    if (!rawRel || rawRel.includes('..')) {
      throw new Error(`非法的下载子目录：${subdir ?? cfg.downloadSubdir}`);
    }
    const rootAbs = path.resolve(workspaceRoot);
    const absDir = path.resolve(rootAbs, rawRel);
    const rel = path.relative(rootAbs, absDir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('下载目录越出工作区沙箱');
    }
    return { absDir, relDir: rel.replace(/\\/g, '/') };
  }

  private async tryDownloadPdf(url: string): Promise<Buffer | null> {
    try {
      const cfg = this.store.getLiteratureConfig();
      const res = await this.fetchFn(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': this.buildUserAgent(cfg.contactEmail),
          Accept: 'application/pdf,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const arr = new Uint8Array(await res.arrayBuffer());
      if (arr.byteLength < 1024 || arr.byteLength > MAX_PDF_BYTES) return null;
      const buf = Buffer.from(arr);
      // Verify genuine PDF magic header so Cloudflare / login HTML pages are never saved as corrupted PDFs
      const header = buf.subarray(0, 1024).toString('latin1');
      if (!header.includes('%PDF-')) return null;
      return buf;
    } catch {
      return null;
    }
  }

  private async tryFetchElsevierFullText(
    doi: string,
  ): Promise<{ ok: boolean; text?: string; entitlementNote?: string }> {
    const secrets = this.store.getLiteratureSecrets();
    if (!secrets.elsevierApiKey) return { ok: false };
    const headers: Record<string, string> = {
      'X-ELS-APIKey': secrets.elsevierApiKey,
      Accept: 'text/plain',
      'User-Agent': USER_AGENT_BASE,
    };
    if (secrets.elsevierInstToken) {
      headers['X-ELS-Insttoken'] = secrets.elsevierInstToken;
    }
    try {
      const res = await this.fetchFn(
        `https://api.elsevier.com/content/article/doi/${encodeURIComponent(doi)}?view=FULL`,
        {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            entitlementNote: `Elsevier API 返回 HTTP ${res.status}（请检查 API Key 或是否在校园网订阅 IP / 配置了 InstToken）`,
          };
        }
        return { ok: false, entitlementNote: `Elsevier API 返回 HTTP ${res.status}` };
      }
      const body = (await res.text()).trim();
      // Distinguish full-text entitlement from short abstract-only stub returned when off-campus
      if (body.length < 1800) {
        return {
          ok: false,
          entitlementNote:
            'Elsevier API 仅返回了元数据/短摘要（通常表示当前网络不在机构订阅 IP 范围内，或需要向图书馆申请 Elsevier InstToken）',
        };
      }
      return { ok: true, text: body };
    } catch (err) {
      return {
        ok: false,
        entitlementNote: `Elsevier API 请求失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async tryFetchSpringerOaFullText(doi: string): Promise<{ ok: boolean; text?: string }> {
    const secrets = this.store.getLiteratureSecrets();
    const oaKey = secrets.springerOpenAccessApiKey || secrets.springerApiKey;
    if (!oaKey) return { ok: false };
    try {
      const params = new URLSearchParams({
        q: `doi:${doi}`,
        api_key: oaKey,
      });
      const res = await this.fetchFn(`https://api.springernature.com/openaccess/jats?${params.toString()}`, {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT_BASE },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) return { ok: false };
      const xml = await res.text();
      if (!/<body[\s>]/i.test(xml)) return { ok: false };
      const plain = extractJatsPlainText(xml);
      if (plain.length < 1500) return { ok: false };
      return { ok: true, text: plain };
    } catch {
      return { ok: false };
    }
  }

  async fetchFullText(input: {
    doi?: string;
    arxivId?: string;
    workspaceRoot: string;
    subdir?: string;
    filename?: string;
  }): Promise<LiteratureFetchResult> {
    const doi = input.doi?.trim() ? normalizeDoi(input.doi) : undefined;
    let arxivId = input.arxivId?.trim() ? normalizeArxivId(input.arxivId) : undefined;
    if (!doi && !arxivId) {
      throw new Error('请提供 doi 或 arxivId');
    }

    const cfg = this.store.getLiteratureConfig();
    const { absDir, relDir } = this.resolveSafeDestDir(input.workspaceRoot, input.subdir);

    let resolvedPaper: LiteraturePaperItem | undefined;
    if (doi) {
      const resolved = await this.resolveDoi(doi);
      resolvedPaper = resolved.paper;
      if (!arxivId && resolvedPaper?.arxivId) {
        arxivId = resolvedPaper.arxivId;
      }
    }

    const baseSlug = input.filename?.trim()
      ? input.filename.trim().replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]/g, '_').replace(/\.(pdf|md)$/i, '')
      : buildSafeFilenameSlug({
          year: resolvedPaper?.year,
          authors: resolvedPaper?.authors,
          title: resolvedPaper?.title,
          doi,
          arxivId,
        });

    const saveFile = async (ext: 'pdf' | 'md', content: Buffer | string) => {
      await fs.mkdir(absDir, { recursive: true });
      const fileName = `${baseSlug}.${ext}`;
      const hostPath = path.join(absDir, fileName);
      if (typeof content === 'string') {
        await fs.writeFile(hostPath, content, 'utf8');
      } else {
        await fs.writeFile(hostPath, content);
      }
      const bytes = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength;
      return {
        hostPath,
        virtualPath: `/workspace/${relDir}/${fileName}`.replace(/\/+/g, '/'),
        bytes,
      };
    };

    // 1. Official arXiv PDF
    if (arxivId) {
      const pdfBuf = await this.tryDownloadPdf(`https://arxiv.org/pdf/${arxivId}.pdf`);
      if (pdfBuf) {
        const saved = await saveFile('pdf', pdfBuf);
        return {
          ok: true,
          doi,
          arxivId,
          source: 'arxiv-pdf',
          format: 'pdf',
          virtualPath: saved.virtualPath,
          localPath: saved.hostPath,
          bytes: saved.bytes,
          title: resolvedPaper?.title,
          landingUrl: `https://arxiv.org/abs/${arxivId}`,
          message: `已从 arXiv 下载全文 PDF 至 ${saved.virtualPath}（${Math.round(saved.bytes / 1024)} KB），可直接用 workspace_read 精读。`,
        };
      }
    }

    // 2. Legal Open Access PDF (Unpaywall / OpenAlex / Semantic Scholar)
    if (resolvedPaper?.openAccessPdfUrl) {
      const pdfBuf = await this.tryDownloadPdf(resolvedPaper.openAccessPdfUrl);
      if (pdfBuf) {
        const saved = await saveFile('pdf', pdfBuf);
        return {
          ok: true,
          doi,
          arxivId,
          source: 'oa-pdf',
          format: 'pdf',
          virtualPath: saved.virtualPath,
          localPath: saved.hostPath,
          bytes: saved.bytes,
          title: resolvedPaper.title,
          landingUrl: resolvedPaper.landingUrl,
          message: `已下载合法开放获取 PDF 至 ${saved.virtualPath}（${Math.round(saved.bytes / 1024)} KB），可直接用 workspace_read 精读。`,
        };
      }
    }

    const notes: string[] = [];

    // 3. Official Elsevier ScienceDirect Full-Text Article Retrieval API (campus subscription / InstToken)
    if (doi && /^10\.1016\//i.test(doi)) {
      const els = await this.tryFetchElsevierFullText(doi);
      if (els.ok && els.text) {
        const header = [
          `# ${resolvedPaper?.title || doi}`,
          '',
          `- **DOI**: ${doi}`,
          resolvedPaper?.authors?.length ? `- **Authors**: ${resolvedPaper.authors.join(', ')}` : '',
          resolvedPaper?.venue ? `- **Journal**: ${resolvedPaper.venue}${resolvedPaper.year ? ` (${resolvedPaper.year})` : ''}` : '',
          '- **Source**: Official Elsevier ScienceDirect Full-Text API',
          '',
          '---',
          '',
        ]
          .filter(Boolean)
          .join('\n');
        const saved = await saveFile('md', `${header}${els.text}\n`);
        return {
          ok: true,
          doi,
          source: 'elsevier-api',
          format: 'markdown',
          virtualPath: saved.virtualPath,
          localPath: saved.hostPath,
          bytes: saved.bytes,
          title: resolvedPaper?.title,
          landingUrl: `https://doi.org/${doi}`,
          message: `已通过 Elsevier 官方全文接口拉取订阅正文并保存至 ${saved.virtualPath}（${Math.round(saved.bytes / 1024)} KB），可直接用 workspace_read 精读。`,
        };
      }
      if (els.entitlementNote) notes.push(els.entitlementNote);
    }

    // 4. Official Springer Nature OpenAccess JATS XML API
    if (doi && /^10\.(1007|1038)\//i.test(doi)) {
      const spr = await this.tryFetchSpringerOaFullText(doi);
      if (spr.ok && spr.text) {
        const header = [
          `# ${resolvedPaper?.title || doi}`,
          '',
          `- **DOI**: ${doi}`,
          resolvedPaper?.authors?.length ? `- **Authors**: ${resolvedPaper.authors.join(', ')}` : '',
          resolvedPaper?.venue ? `- **Journal**: ${resolvedPaper.venue}${resolvedPaper.year ? ` (${resolvedPaper.year})` : ''}` : '',
          '- **Source**: Official Springer Nature OpenAccess JATS API',
          '',
          '---',
          '',
        ]
          .filter(Boolean)
          .join('\n');
        const saved = await saveFile('md', `${header}${spr.text}\n`);
        return {
          ok: true,
          doi,
          source: 'springer-oa-api',
          format: 'markdown',
          virtualPath: saved.virtualPath,
          localPath: saved.hostPath,
          bytes: saved.bytes,
          title: resolvedPaper?.title,
          landingUrl: `https://doi.org/${doi}`,
          message: `已通过 Springer Nature 官方 OA 接口拉取全文并保存至 ${saved.virtualPath}（${Math.round(saved.bytes / 1024)} KB）。`,
        };
      }
    }

    const landingUrl = resolvedPaper?.landingUrl || (doi ? `https://doi.org/${doi}` : `https://arxiv.org/abs/${arxivId}`);
    const extraReason = notes.length > 0 ? `（${notes.join('；')}）` : '';
    return {
      ok: false,
      doi,
      arxivId,
      title: resolvedPaper?.title,
      landingUrl,
      customPortals: cfg.customPortals.length > 0 ? cfg.customPortals : undefined,
      message: `未获取到免费 OA 或 API 订阅全文${extraReason}。可点击官方链接 ${landingUrl} 在已登录校园网/个人订阅门户的浏览器中下载 PDF 到 /workspace/${relDir}/ 后，AI 可直接用 workspace_read 精读。`,
    };
  }

  async testConnections(): Promise<LiteratureTestProviderStatus[]> {
    const cfg = this.store.getLiteratureConfig();
    const secrets = this.store.getLiteratureSecrets();

    const probe = async (
      provider: LiteratureProviderId,
      name: string,
      configured: boolean,
      fn: () => Promise<string>,
    ): Promise<LiteratureTestProviderStatus> => {
      if (!configured) {
        return { provider, name, configured: false, ok: false, latencyMs: 0, detail: '未配置 Key（可选）' };
      }
      const t0 = Date.now();
      try {
        const detail = await fn();
        return { provider, name, configured: true, ok: true, latencyMs: Date.now() - t0, detail };
      } catch (err) {
        return {
          provider,
          name,
          configured: true,
          ok: false,
          latencyMs: Date.now() - t0,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const results = await Promise.all([
      probe('openalex', 'OpenAlex', true, async () => {
        const items = await this.searchOpenAlex('laser diagnostics combustion', 1);
        return items.length > 0
          ? `正常（${cfg.hasOpenAlexApiKey ? '已启用 API Key' : cfg.contactEmail ? '礼貌池' : '免费公共池'}）`
          : '已连通但返回空';
      }),
      probe('crossref', 'Crossref (DOI 权威库)', true, async () => {
        const items = await this.searchCrossref('combustion', 1);
        return items.length > 0 ? `正常（${cfg.contactEmail ? '礼貌池已启用' : '公共池'}）` : '已连通';
      }),
      probe('arxiv', 'arXiv (预印本全文)', true, async () => {
        const items = await this.searchArxiv('optics', 1);
        return items.length > 0 ? '正常（支持 PDF 直下）' : '已连通';
      }),
      probe('unpaywall', 'Unpaywall (合法 OA 全文)', Boolean(cfg.contactEmail), async () => {
        const res = await this.lookupUnpaywall('10.1038/nature12373');
        return res ? '正常（已启用合法 OA PDF 探测）' : '未返回数据';
      }),
      probe('semantic-scholar', 'Semantic Scholar', Boolean(secrets.semanticScholarApiKey), async () => {
        const items = await this.searchSemanticScholar('non-line-of-sight imaging', 1);
        return `正常（专属 Key 通道，命中 ${items.length} 条）`;
      }),
      probe('elsevier', 'Elsevier / ScienceDirect', Boolean(secrets.elsevierApiKey), async () => {
        const items = await this.searchElsevier('combustion', 1);
        const testFull = await this.tryFetchElsevierFullText('10.1016/j.combustflame.2020.04.018');
        const fullTag = testFull.ok
          ? '校园订阅全文接口可用 ✅'
          : '检索正常（全文拉取需校园网 IP 或 InstToken）';
        return `命中 ${items.length} 条 · ${fullTag}`;
      }),
      probe('springer', 'Springer Nature', Boolean(secrets.springerApiKey || secrets.springerOpenAccessApiKey), async () => {
        const parts: string[] = [];
        if (secrets.springerApiKey) {
          const items = await this.searchSpringer('optics', 1);
          parts.push(`Meta 正常（命中 ${items.length} 条）`);
        }
        if (secrets.springerOpenAccessApiKey) {
          const oaProbe = await this.fetchFn(
            `https://api.springernature.com/openaccess/jats?q=optics&p=1&api_key=${encodeURIComponent(secrets.springerOpenAccessApiKey)}`,
            { method: 'GET', headers: { 'User-Agent': USER_AGENT_BASE }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          );
          if (!oaProbe.ok) {
            const hint =
              oaProbe.status === 401 || oaProbe.status === 403
                ? '（请确认填写的是 Springer 后台 Open Access 专属 Key，而非 Meta Key）'
                : '';
            throw new Error(`Open Access API HTTP ${oaProbe.status}${hint}`);
          }
          parts.push('OA 全文接口可用 ✅');
        } else {
          parts.push('未填 Open Access 独立 Key（可选）');
        }
        return parts.join(' · ');
      }),
      probe('ieee', 'IEEE Xplore', Boolean(secrets.ieeeApiKey), async () => {
        const items = await this.searchIeee('tomography', 1);
        return `正常（命中 ${items.length} 条）`;
      }),
    ]);

    return results;
  }

  /**
   * Produces a strictly sanitized prompt summary telling AI models which official academic APIs
   * are ready (never exposing raw API keys!).
   */
  buildPromptGuidance(params: { provider: ProviderId; daemonPort?: number; workspaceId?: string }): string | null {
    const cfg = this.store.getLiteratureConfig();
    if (!cfg.enabled) return null;

    const activeSources: string[] = ['OpenAlex', 'Crossref', 'arXiv'];
    if (cfg.contactEmail) activeSources.push('Unpaywall (OA)');
    if (cfg.hasSemanticScholarApiKey) activeSources.push('Semantic Scholar (API Key)');
    if (cfg.hasElsevierApiKey) {
      activeSources.push(
        cfg.hasElsevierInstToken
          ? 'Elsevier/ScienceDirect (API Key + InstToken)'
          : 'Elsevier/ScienceDirect (API Key)',
      );
    }
    if (cfg.hasSpringerApiKey || cfg.hasSpringerOpenAccessApiKey) {
      activeSources.push(
        cfg.hasSpringerApiKey && cfg.hasSpringerOpenAccessApiKey
          ? 'Springer Nature (Meta + OA Full-Text API)'
          : cfg.hasSpringerOpenAccessApiKey
            ? 'Springer Nature (OA Full-Text API)'
            : 'Springer Nature (Meta API)',
      );
    }
    if (cfg.hasIeeeApiKey) activeSources.push('IEEE Xplore (API Key)');

    const lines: string[] = [
      '<literature_tools>',
      `Official academic search & DOI verification is enabled. Active engines: ${activeSources.join(', ')}.`,
      'ALWAYS verify DOIs, authors, years, and abstracts via these official APIs instead of guessing or fabricating citations.',
    ];
    if (cfg.preferNonOa) {
      lines.push(
        'USER PREFERENCE (Non-OA Priority): Prioritize traditional non-OA subscription peer-reviewed journals (e.g., Elsevier, IEEE, Springer, Optica, ASME subscription venues) over OA-only journals or arXiv preprints when ranking, selecting, and citing papers. Only include OA or preprint papers when seminal or explicitly requested.',
      );
    }

    if (params.provider === 'claude-vps') {
      lines.push(
        '- Search papers: `mcp__myharness__literature_search` (query, limit, yearFrom, yearTo, providers, openAccessOnly)',
        '- Verify DOI + get BibTeX + check OA/subscription eligibility: `mcp__myharness__literature_resolve_doi` (doi)',
        `- Download OA PDF or official subscribed full text (Elsevier/Springer/arXiv) into /workspace/${cfg.downloadSubdir}/: \`mcp__myharness__literature_fetch_oa\` (doi or arxivId) — then inspect with \`workspace_read\`.`,
      );
    } else {
      const apiBase = `http://127.0.0.1:${params.daemonPort ?? 47821}/api/literature`;
      lines.push(
        `- Search papers: POST ${apiBase}/search with JSON {"query":"...","limit":10,"yearFrom":2020}`,
        `- Verify DOI + BibTeX: POST ${apiBase}/resolve-doi with JSON {"doi":"10.1016/..."}`,
        `- Download OA / official subscribed full text to workspace (${cfg.downloadSubdir}/): POST ${apiBase}/fetch with JSON {"workspaceId":"${params.workspaceId ?? ''}","doi":"10.1016/..."}`,
      );
    }

    if (cfg.customPortals.length > 0) {
      const portalNames = cfg.customPortals.map((p) => `${p.name} (${p.url})`).join('; ');
      lines.push(
        `User's locally configured library/subscription portals (for closed-access PDFs unavailable via API, give the user the verified DOI & portal link or use browser assistance if asked): ${portalNames}`,
      );
    }

    lines.push('</literature_tools>');
    return lines.join('\n');
  }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LiteratureService,
  buildBibtexFromPaper,
  normalizeArxivId,
  normalizeDoi,
  type FetchLike,
} from '../src/bridge/literature-service.js';
import { LocalMcpBridgeHandler } from '../src/bridge/local-mcp-server.js';
import { HarnessStore } from '../src/storage/workspace-store.js';

const tempDirs: string[] = [];
const stores: HarnessStore[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mockResponse(body: string | Buffer, status = 200, contentType = 'application/json'): Response {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return new Response(new Uint8Array(bytes), {
    status,
    headers: { 'content-type': contentType },
  });
}

describe('LiteratureService & Encrypted Literature Config', () => {
  it('encrypts all official publisher API keys at rest and never leaks plaintext via config or prompt', () => {
    const dataDir = makeTempDir('theteam-lit-store-');
    const store = new HarnessStore(dataDir);
    stores.push(store);

    const elsSecret = 'els-super-secret-key-1234567890ab';
    const instSecret = 'inst-super-secret-token-xyz';
    const s2Secret = 's2-secret-key-987654';

    const saved = store.saveLiteratureConfig({
      enabled: true,
      contactEmail: 'aron@cjlu.edu.cn',
      downloadSubdir: 'papers/refs',
      elsevierApiKey: elsSecret,
      elsevierInstToken: instSecret,
      semanticScholarApiKey: s2Secret,
      springerApiKey: 'spr-secret-key',
      ieeeApiKey: 'ieee-secret-key',
      openAlexApiKey: 'oa-secret-key',
      customPortals: [{ name: '校图书馆', url: 'https://lib.cjlu.edu.cn/', note: '校园网直连' }],
    });

    expect(saved.enabled).toBe(true);
    expect(saved.contactEmail).toBe('aron@cjlu.edu.cn');
    expect(saved.downloadSubdir).toBe('papers/refs');
    expect(saved.hasElsevierApiKey).toBe(true);
    expect(saved.hasElsevierInstToken).toBe(true);
    expect(saved.hasSemanticScholarApiKey).toBe(true);
    expect(saved.hasSpringerApiKey).toBe(true);
    expect(saved.hasIeeeApiKey).toBe(true);
    expect(saved.hasOpenAlexApiKey).toBe(true);
    expect(saved.customPortals).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain(elsSecret);
    expect(JSON.stringify(saved)).not.toContain(instSecret);
    expect(JSON.stringify(saved)).not.toContain(s2Secret);

    // Secrets decrypt cleanly internally
    const secrets = store.getLiteratureSecrets();
    expect(secrets.elsevierApiKey).toBe(elsSecret);
    expect(secrets.elsevierInstToken).toBe(instSecret);
    expect(secrets.semanticScholarApiKey).toBe(s2Secret);

    // Prompt guidance mentions active engines but NEVER leaks raw keys
    const svc = new LiteratureService(store);
    const prompt = svc.buildPromptGuidance({ provider: 'claude-vps', workspaceId: 'w1' }) ?? '';
    expect(prompt).toContain('<literature_tools>');
    expect(prompt).toContain('Elsevier/ScienceDirect (API Key + InstToken)');
    expect(prompt).toContain('mcp__myharness__literature_search');
    expect(prompt).not.toContain(elsSecret);
    expect(prompt).not.toContain(instSecret);

    // Clearing a single key leaves others intact
    const cleared = store.saveLiteratureConfig({ clearElsevierInstToken: true });
    expect(cleared.hasElsevierInstToken).toBe(false);
    expect(cleared.hasElsevierApiKey).toBe(true);

    // Path traversal rejected
    expect(() => store.saveLiteratureConfig({ downloadSubdir: '../escape' })).toThrow();
  });

  it('aggregates & deduplicates OpenAlex + Crossref + arXiv + Elsevier results and generates BibTeX', async () => {
    const dataDir = makeTempDir('theteam-lit-search-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    store.saveLiteratureConfig({
      contactEmail: 'researcher@cjlu.edu.cn',
      elsevierApiKey: 'test-els-key',
    });

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.openalex.org/works?')) {
        return mockResponse(
          JSON.stringify({
            results: [
              {
                title: 'Tomographic reconstruction of hydrogen flame emissions',
                publication_year: 2024,
                doi: 'https://doi.org/10.1016/j.combustflame.2024.113001',
                cited_by_count: 27,
                authorships: [{ author: { display_name: 'Alice Zhang' } }, { author: { display_name: 'Bob Li' } }],
                primary_location: {
                  landing_page_url: 'https://doi.org/10.1016/j.combustflame.2024.113001',
                  source: { display_name: 'Combustion and Flame' },
                },
                open_access: { is_oa: false },
                abstract_inverted_index: { Hydrogen: [0], flame: [1], tomography: [2], study: [3] },
              },
            ],
          }),
        );
      }
      if (url.startsWith('https://api.crossref.org/works?')) {
        return mockResponse(JSON.stringify({ message: { items: [] } }));
      }
      if (url.startsWith('https://export.arxiv.org/api/query?')) {
        return mockResponse(
          `<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry>
              <id>http://arxiv.org/abs/2402.09999v1</id>
              <published>2024-02-15T00:00:00Z</published>
              <title>Non-line-of-sight thermal imaging in enclosures</title>
              <summary>Fast inverse solver for diffuse reflections.</summary>
              <author><name>Carol Wang</name></author>
            </entry>
          </feed>`,
          200,
          'application/atom+xml',
        );
      }
      if (url.startsWith('https://api.elsevier.com/content/search/sciencedirect?')) {
        return mockResponse(
          JSON.stringify({
            'search-results': {
              entry: [
                {
                  'dc:title': 'Tomographic reconstruction of hydrogen flame emissions',
                  'prism:doi': '10.1016/j.combustflame.2024.113001',
                  'prism:coverDate': '2024-06-01',
                  'prism:publicationName': 'Combustion and Flame',
                  'dc:creator': 'Alice Zhang',
                  openaccess: '0',
                },
              ],
            },
          }),
        );
      }
      return mockResponse('not found', 404, 'text/plain');
    };

    const svc = new LiteratureService(store, mockFetch);
    const res = await svc.search({ query: 'hydrogen flame tomography', limit: 10 });

    expect(res.providersQueried).toEqual(expect.arrayContaining(['openalex', 'crossref', 'arxiv', 'elsevier']));
    // Duplicate DOI from OpenAlex + Elsevier MUST merge into 1 entry with both sources recorded
    const elsPaper = res.papers.find((p) => p.doi === '10.1016/j.combustflame.2024.113001');
    expect(elsPaper).toBeTruthy();
    expect(elsPaper?.sources).toEqual(expect.arrayContaining(['openalex', 'elsevier']));
    expect(elsPaper?.abstract).toBe('Hydrogen flame tomography study');
    expect(elsPaper?.citationCount).toBe(27);

    const arxivPaper = res.papers.find((p) => p.arxivId === '2402.09999v1');
    expect(arxivPaper?.openAccessPdfUrl).toBe('https://arxiv.org/pdf/2402.09999v1.pdf');

    const bib = buildBibtexFromPaper(elsPaper!);
    expect(bib).toContain('@article{zhang2024tomographic,');
    expect(bib).toContain('doi = {10.1016/j.combustflame.2024.113001}');
    expect(normalizeDoi('https://doi.org/10.1016/j.fuel.2024.1.')).toBe('10.1016/j.fuel.2024.1');
    expect(normalizeArxivId('https://arxiv.org/pdf/2402.09999v1.pdf')).toBe('2402.09999v1');
  });

  it('downloads genuine OA PDFs, rejects fake HTML error pages, and pulls subscribed Elsevier full text via API', async () => {
    const dataDir = makeTempDir('theteam-lit-fetch-data-');
    const wsRoot = makeTempDir('theteam-lit-fetch-ws-');
    const store = new HarnessStore(dataDir);
    stores.push(store);
    store.saveLiteratureConfig({
      contactEmail: 'aron@cjlu.edu.cn',
      elsevierApiKey: 'valid-els-key',
      elsevierInstToken: 'valid-inst-tok',
    });

    const fakePdfBytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2048, 0x41)]);
    const fakeFullText = `Introduction\n${'Combustion diagnostics experimental data and radiative transfer equations. '.repeat(45)}`;
    let seenElsHeaders: Record<string, string> = {};

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes('arxiv.org/pdf/2402.09999.pdf')) {
        return mockResponse(fakePdfBytes, 200, 'application/pdf');
      }
      if (url.includes('api.crossref.org/works/10.1016')) {
        return mockResponse(
          JSON.stringify({
            message: {
              DOI: '10.1016/j.combustflame.2024.113001',
              title: ['Subscribed Elsevier Flame Study'],
              author: [{ given: 'Alice', family: 'Zhang' }],
              'published-print': { 'date-parts': [[2024]] },
              'container-title': ['Combustion and Flame'],
            },
          }),
        );
      }
      if (url.includes('api.openalex.org/works/')) {
        return mockResponse('{}', 404);
      }
      if (url.includes('api.unpaywall.org/v2/10.1016')) {
        // Pretend Unpaywall returns an HTML paywall URL that is NOT a valid PDF -> service must reject it & fall back to Elsevier API!
        return mockResponse(
          JSON.stringify({
            is_oa: true,
            best_oa_location: { url_for_pdf: 'https://fake-portal.example/not-a-pdf.html' },
          }),
        );
      }
      if (url === 'https://fake-portal.example/not-a-pdf.html') {
        return mockResponse('<html><body>Please verify you are human</body></html>', 200, 'text/html');
      }
      if (url.startsWith('https://api.elsevier.com/content/article/doi/10.1016')) {
        seenElsHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return mockResponse(fakeFullText, 200, 'text/plain');
      }
      return mockResponse('not found', 404);
    };

    const svc = new LiteratureService(store, mockFetch);

    // 1. arXiv PDF saves cleanly with %PDF magic verification
    const arxivRes = await svc.fetchFullText({ arxivId: '2402.09999', workspaceRoot: wsRoot });
    expect(arxivRes.ok).toBe(true);
    expect(arxivRes.source).toBe('arxiv-pdf');
    expect(arxivRes.format).toBe('pdf');
    expect(arxivRes.virtualPath).toMatch(/^\/workspace\/literature\/.+\.pdf$/);
    expect(fs.existsSync(arxivRes.localPath!)).toBe(true);

    // 2. HTML disguised as PDF is rejected, falling back cleanly to official Elsevier Full-Text API!
    const elsRes = await svc.fetchFullText({
      doi: '10.1016/j.combustflame.2024.113001',
      workspaceRoot: wsRoot,
    });
    expect(elsRes.ok).toBe(true);
    expect(elsRes.source).toBe('elsevier-api');
    expect(elsRes.format).toBe('markdown');
    expect(seenElsHeaders['x-els-apikey']).toBe('valid-els-key');
    expect(seenElsHeaders['x-els-insttoken']).toBe('valid-inst-tok');
    const savedMd = fs.readFileSync(elsRes.localPath!, 'utf8');
    expect(savedMd).toContain('# Subscribed Elsevier Flame Study');
    expect(savedMd).toContain('Combustion diagnostics experimental data');
  });

  it('exposes literature_search/resolve_doi in read-only MCP mode and gates literature_fetch_oa to writable mode', async () => {
    const wsRoot = makeTempDir('theteam-lit-mcp-');
    const makeHandler = (permission: 'read-only' | 'full-auto') =>
      new LocalMcpBridgeHandler({
        runId: 'run-lit',
        provider: 'claude-vps',
        workspaceRoot: wsRoot,
        permission,
        emit: () => {},
        requestApproval: async () => 'allow-once',
        literatureBridge: {
          search: async () => JSON.stringify({ papers: [] }),
          resolveDoi: async () => JSON.stringify({ found: true }),
          fetchFullText: async () => JSON.stringify({ ok: true }),
        },
      });

    const roTools = makeHandler('read-only').getVisibleTools().map((t) => t.name);
    expect(roTools).toContain('literature_search');
    expect(roTools).toContain('literature_resolve_doi');
    expect(roTools).not.toContain('literature_fetch_oa');

    const rwTools = makeHandler('full-auto').getVisibleTools().map((t) => t.name);
    expect(rwTools).toEqual(
      expect.arrayContaining(['literature_search', 'literature_resolve_doi', 'literature_fetch_oa']),
    );
  });
});

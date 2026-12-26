/**
 * @fileoverview Optional Firecrawl full-text Markdown scraper (/v2/scrape) for bear_read.
 *
 * Activated strictly when the user configures BEAR_FIRECRAWL_API_KEY, and only after
 * zero-cost PMC JATS XML / arXiv / listed OA PDF extraction paths do not yield full text.
 */
import { isNoiseOrBlockedDomain, isSafePublicUrl } from '../src/search/parallel-mcp.mjs';

const MAX_FIRECRAWL_BYTES = 4 * 1024 * 1024;
const MAX_PARSE_CHARS = 400_000;
const PAYWALL_STUB_RE = /\b(?:purchase\s+this\s+article|institutional\s+login|sign\s+in\s+through\s+your\s+institution|access\s+through\s+your\s+institution|get\s+access\s+to\s+the\s+full\s+version|subscribe\s+to\s+(?:read|continue)|verify\s+you\s+are\s+human|enable\s+javascript\s+and\s+cookies|cloudflare\s+ray\s+id)\b/i;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function isSafeHttpsArticleUrl(raw) {
  if (!isSafePublicUrl(raw) || isNoiseOrBlockedDomain(raw)) return false;
  try {
    return new URL(raw.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseMarkdownSections(rawMarkdown) {
  const cleaned = String(rawMarkdown ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_PARSE_CHARS);
  if (!cleaned) return { text: '', sections: [] };
  const headingMatches = [...cleaned.matchAll(/^(#{1,4})\s+([^\n]{2,160})$/gm)];
  const sections = [];
  for (let i = 0; i < headingMatches.length; i++) {
    const cur = headingMatches[i];
    const title = cur[2].replace(/[*_`[\]]+/g, '').trim();
    const start = cur.index;
    const end = i + 1 < headingMatches.length ? headingMatches[i + 1].index : cleaned.length;
    if (!title || end <= start) continue;
    const slug = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || `sec-${i + 1}`;
    sections.push({ id: slug, title, start, end });
  }
  return { text: cleaned, sections };
}

export async function scrapeViaFirecrawl(candidates, { firecrawlKey, firecrawlBaseUrl, signal, request = fetch, abstractLen = 0 }) {
  const base = String(firecrawlBaseUrl || 'https://api.firecrawl.dev').replace(/\/+$/, '');
  const endpoint = `${base}/v2/scrape`;
  let lastCode = 'FIRECRAWL_UNAVAILABLE';
  for (const targetUrl of candidates) {
    if (!isSafeHttpsArticleUrl(targetUrl)) continue;
    let res;
    try {
      const attemptSig = signal ? AbortSignal.any([signal, AbortSignal.timeout(22_000)]) : AbortSignal.timeout(22_000);
      res = await request(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: attemptSig,
        headers: {
          authorization: `Bearer ${firecrawlKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          url: targetUrl,
          formats: ['markdown'],
          onlyMainContent: true,
        }),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastCode = 'FIRECRAWL_NETWORK_ERROR';
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      lastCode = res.status === 401 || res.status === 403 ? 'FIRECRAWL_AUTH_FAILED'
        : res.status === 402 ? 'FIRECRAWL_QUOTA_EXHAUSTED'
          : res.status === 429 ? 'FIRECRAWL_RATE_LIMITED'
            : `FIRECRAWL_HTTP_${res.status}`;
      if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) break;
      continue;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_FIRECRAWL_BYTES) {
        tooLarge = true;
        await res.body?.cancel?.().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(chunk));
    }
    if (tooLarge) {
      lastCode = 'FIRECRAWL_TOO_LARGE';
      continue;
    }
    let payload = null;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { payload = null; }
    const data = payload?.data;
    const meta = isObject(data?.metadata) ? data.metadata : {};
    const statusCode = Number(meta.statusCode ?? 200);
    if (payload?.success !== true || typeof data?.markdown !== 'string' || (Number.isFinite(statusCode) && statusCode >= 400)) {
      lastCode = 'FIRECRAWL_SCRAPE_FAILED';
      continue;
    }
    const { text, sections } = parseMarkdownSections(data.markdown);
    const minSubstantiveChars = Math.max(900, abstractLen > 0 ? abstractLen + 350 : 900);
    if (text.length < minSubstantiveChars || (text.length < 3000 && PAYWALL_STUB_RE.test(text))) {
      lastCode = 'FIRECRAWL_PAYWALL_OR_STUB';
      continue;
    }
    const resolvedUrl = isSafeHttpsArticleUrl(meta.sourceURL) ? meta.sourceURL.trim() : targetUrl;
    return {
      ok: true,
      text,
      sections,
      title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim().slice(0, 1_000) : null,
      documentUrl: resolvedUrl,
    };
  }
  return { ok: false, code: lastCode };
}

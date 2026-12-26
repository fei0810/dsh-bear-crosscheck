import { normalizeDoi } from './corpus-query.mjs';

export function sanitizeExtractedText(rawStr) {
  const s = String(rawStr ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += s[i];
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export function extractHtmlHeadIdentifiers(rawHtml, url = '') {
  const head = String(rawHtml ?? '').slice(0, 64000);
  const dois = new Set();
  const titles = [];
  const pdfUrls = [];
  let arxiv = null;
  const extractDoi = raw => {
    const m = /10\.\d{4,9}\/[^\s"'\u3002\uff0c]+/i.exec(String(raw ?? '').trim());
    return m ? normalizeDoi(m[0]) : normalizeDoi(String(raw ?? ''));
  };
  const pushPdfUrl = rawHref => {
    if (!rawHref) return;
    try {
      const resolved = url ? new URL(String(rawHref).trim(), url).href : new URL(String(rawHref).trim()).href;
      if (/^https?:\/\//i.test(resolved) && !pdfUrls.includes(resolved)) pdfUrls.push(resolved);
    } catch {}
  };
  for (const m of head.matchAll(/<meta\b([^>]{1,600})>/gi)) {
    const attrs = m[1];
    const nameM = /\b(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const contM = /\bcontent\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (!nameM || !contM) continue;
    const k = nameM[1].toLowerCase().trim();
    const v = contM[1].trim();
    if (!v) continue;
    if (k === 'citation_doi' || k === 'dc.identifier' || k === 'prism.doi' || k === 'bepress_citation_doi') {
      const d = extractDoi(v);
      if (d) dois.add(d);
    } else if ((k === 'citation_title' || k === 'dc.title' || k === 'og:title') && !titles.includes(v)) {
      titles.push(v.slice(0, 300));
    } else if (k === 'citation_pdf_url') {
      pushPdfUrl(v);
    } else if (k === 'citation_arxiv_id' && !arxiv) {
      const am = /(\d{4}\.\d{4,5})(?:v\d+)?/i.exec(v);
      if (am) arxiv = am[1];
    }
  }
  for (const dm of String(rawHtml ?? '').matchAll(/\bhref\s*=\s*["']([^"']*\/bitstreams?\/[^"']+\/(?:download|content)[^"']*)["']/gi)) {
    pushPdfUrl(dm[1]);
    if (pdfUrls.length >= 4) break;
  }
  const rsM = /researchsquare\.com\/article\/rs-(\d+)\/v(\d+)/i.exec(String(url ?? ''));
  if (rsM) dois.add(`10.21203/rs.3.rs-${rsM[1]}/v${rsM[2]}`.toLowerCase());
  const axUrlM = /(?:arxiv\.org|ar5iv\.labs\.arxiv\.org)\/(?:abs|html|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?/i.exec(String(url ?? ''));
  if (axUrlM && !arxiv) arxiv = axUrlM[1];
  if (arxiv) dois.add(`10.48550/arxiv.${arxiv}`.toLowerCase());
  return { dois: [...dois], titles: titles.slice(0, 3), ...(arxiv ? { arxiv } : {}), ...(pdfUrls.length ? { pdf_urls: pdfUrls.slice(0, 4) } : {}) };
}

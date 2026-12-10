import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const cache = new Map();
export function clearHtmlEvidenceCache() { cache.clear(); }
const NON_SUBSTANTIVE_RE = /(?:403\s+Forbidden|404\s+Not\s+Found|Access\s+Denied|Enable\s+JavaScript\s+and\s+cookies|Just\s+a\s+moment\.\.\.|Page\s+not\s+found|IOPscience[^\n]{0,80}error|Please\s+turn\s+JavaScript\s+on)/i;
const CAPTCHA_OR_WALL_RE = /(?:captcha|antip=web_hd|verify\s+you\s+are\s+human|cloudflare|ddos-guard|sign\s+in\s+to\s+(?:view|access|download)|institutional\s+access|subscribe\s+to\s+read|cookie\s+preferences|redirecting\.\.\.|javascript\s+is\s+disabled)/i;
const WITHDRAWAL_NOTICE_RE = /\b(?:withdrawn|superseded|retracted|replaced\s+by|no\s+longer\s+active|this\s+article\s+has\s+been\s+retracted|erratum\s+only)\b/i;
const REPO_SHELL_URL_RE = /(?:\/handle\/\d|\/items\/[0-9a-f-]{8,}|\/bitstreams?\/)/i;
const REPO_BOILERPLATE_LINE_RE = /\b(?:Download|Citation|Show full item record|Collections|URI|Files in this item|Rights|Creative Commons|DSpace|Metadata)\b/i;
const SUBSTANTIVE_BODY_RE = /\b(?:Methods|Results|Discussion|Introduction|Conclusions?|Normative\s+references|摘要|实验|方法|结果|讨论)\b/i;

export function sanitizeExtractedText(rawStr) {
  let s = String(rawStr ?? '')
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

export function classifyWebPageSubstance(rawText, { url = '', rawHtml = '' } = {}) {
  const txt = String(rawText ?? '').trim();
  const compactLen = txt.replace(/\s+/g, '').length;
  const hasRefresh = rawHtml ? /http-equiv\s*=\s*["']?refresh/i.test(String(rawHtml).slice(0, 2000)) : false;
  if (hasRefresh) return { non_substantive_page: true, stub_reason: 'meta_refresh_redirect', withdrawal_notice: false };
  if ((compactLen < 3500 && CAPTCHA_OR_WALL_RE.test(txt)) || /\/(?:captcha|challenge|login)\b/i.test(String(url ?? ''))) {
    return { non_substantive_page: true, stub_reason: 'captcha_or_access_wall', withdrawal_notice: false };
  }
  const first600 = txt.slice(0, 600);
  if (compactLen < 2500 && WITHDRAWAL_NOTICE_RE.test(first600) && !SUBSTANTIVE_BODY_RE.test(txt)) {
    return { non_substantive_page: true, stub_reason: 'withdrawal_or_retraction_notice', withdrawal_notice: true };
  }
  if (compactLen < 1200 && NON_SUBSTANTIVE_RE.test(txt)) {
    return { non_substantive_page: true, stub_reason: 'http_or_js_stub', withdrawal_notice: false };
  }
  if (REPO_SHELL_URL_RE.test(String(url ?? '')) && !/\.pdf(?:$|[?#])/i.test(String(url ?? ''))) {
    const substParas = txt.split(/\n+/).filter(ln => {
      const t = ln.trim();
      return t.length >= 180 && !REPO_BOILERPLATE_LINE_RE.test(t);
    });
    if (substParas.length < 3) {
      return { non_substantive_page: true, stub_reason: 'repository_navigation_shell', withdrawal_notice: false };
    }
  }
  if (compactLen < 200) return { non_substantive_page: true, stub_reason: 'too_short', withdrawal_notice: false };
  return { non_substantive_page: false, stub_reason: null, withdrawal_notice: false };
}
const parser = String.raw`import sys,json,re
from html.parser import HTMLParser
SKIP_TAGS={'script','style','template','noscript','nav','header','footer','aside','form','svg','menu','button'}
BLOCK_TAGS={'p','div','section','article','main','h1','h2','h3','h4','li','br','tr','td','th','blockquote','title'}
class Text(HTMLParser):
 def __init__(self):
  super().__init__(convert_charrefs=True); self.skip=[]; self.parts=[]; self.main_parts=[]; self.main_depth=0; self.in_title=False; self.title=[]
 def handle_starttag(self,tag,attrs):
  if tag in SKIP_TAGS:
   self.skip.append(tag); return
  if not self.skip:
   ad=dict(attrs or [])
   if tag in ('main','article') or str(ad.get('role','')).lower()=='main':
    self.main_depth+=1
   if tag=='title': self.in_title=True
   if tag in BLOCK_TAGS:
    self.parts.append('\n')
    if self.main_depth>0: self.main_parts.append('\n')
 def handle_endtag(self,tag):
  if self.skip:
   if tag==self.skip[-1]: self.skip.pop()
   return
  if tag=='title': self.in_title=False
  if tag in ('main','article') and self.main_depth>0:
   self.main_depth-=1
  if tag in BLOCK_TAGS:
   self.parts.append('\n')
   if self.main_depth>0: self.main_parts.append('\n')
 def handle_data(self,data):
  if not self.skip:
   self.parts.append(data)
   if self.in_title: self.title.append(data)
   if self.main_depth>0: self.main_parts.append(data)
raw=sys.stdin.read()
p=Text(); p.feed(raw)
clean=lambda s:re.sub(r'\n{3,}','\n\n',re.sub(r'\n[ \t]+','\n',re.sub(r'[ \t\r\f\v]+',' ',s))).strip()
full_text=clean(''.join(p.parts))
main_text=clean(''.join(p.main_parts))
title_text=clean(''.join(p.title))
full_compact=len(re.sub(r'\s+','',full_text))
main_compact=len(re.sub(r'\s+','',main_text))
if main_compact>=400 and main_compact>=int(0.6*full_compact):
 chosen=(f"{title_text}\n\n{main_text}" if title_text and title_text not in main_text[:200] else main_text)
else:
 chosen=full_text
sys.stdout.write(chosen)`;
export function extractHtmlHeadIdentifiers(rawHtml, url = '') {
  const head = String(rawHtml ?? '').slice(0, 64000);
  const dois = new Set();
  const titles = [];
  const pdfUrls = [];
  let arxiv = null;
  const normDoi = raw => {
    const m = /10\.\d{4,9}\/[^\s<>"')\]\}，。]+/i.exec(String(raw ?? '').trim());
    return m ? m[0].replace(/[.,;:)\]]+$/, '').toLowerCase() : null;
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
      const d = normDoi(v);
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

export function htmlEvidence(raw, contentType = '', url = '') {
  if (!/text\/html/i.test(contentType) && !/^\s*(?:<!doctype html|<html\b)/i.test(raw)) return { text: raw, normalization: null };
  const hash = createHash('sha256').update(raw + '\0' + url).digest('hex');
  if (cache.has(hash)) return cache.get(hash);
  const headIds = extractHtmlHeadIdentifiers(raw, url);
  const result = spawnSync('python3', ['-I', '-c', parser], { input: raw, encoding: 'utf8', timeout: 10000, maxBuffer: 8388608,
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PYTHONNOUSERSITE: '1', PYTHONSAFEPATH: '1' } });
  const projectedRaw = result.status === 0 && result.stdout?.trim() ? result.stdout : '';
  const projected = projectedRaw ? sanitizeExtractedText(projectedRaw) : '';
  const stub = projected ? classifyWebPageSubstance(projected, { url, rawHtml: raw }) : { non_substantive_page: true, stub_reason: 'html_projection_failed', withdrawal_notice: false };
  const nonSubstantive = stub.non_substantive_page;
  const warningHeader = stub.withdrawal_notice
    ? '[WARNING: withdrawal/superseded notice only — do NOT cite normative clauses, definitions, or quantitative findings from this page]'
    : '[WARNING: fetched page appears to be a navigation/redirect/CAPTCHA/access-denied stub with no article body; do NOT cite specific empirical claims from this fetch — acquire fulltext via another open source, acquire_pdf, or read_public_article(fulltext=true)]';
  const finalText = !projected
    ? raw
    : nonSubstantive
    ? `${warningHeader}\n${projected}`
    : projected;
  const entry = { text: finalText, normalization: !projected ? { method: 'html_projection_failed_raw_retained', non_substantive_page: true, stub_reason: 'html_projection_failed' } : {
    method: 'stdlib_HTMLParser_text_projection_v2', raw_sha256: createHash('sha256').update(raw).digest('hex'), raw_chars: raw.length, semantic_chars: finalText.length,
    non_substantive_page: nonSubstantive,
    ...(stub.stub_reason ? { stub_reason: stub.stub_reason } : {}),
    ...(stub.withdrawal_notice ? { withdrawal_notice: true } : {}),
    ...(headIds.dois.length ? { extracted_dois: headIds.dois } : {}),
    ...(headIds.titles.length ? { extracted_titles: headIds.titles } : {}),
    ...(headIds.arxiv ? { extracted_arxiv: headIds.arxiv } : {}),
    ...(headIds.pdf_urls?.length ? { extracted_pdf_urls: headIds.pdf_urls } : {}),
    semantic_sha256: createHash('sha256').update(finalText).digest('hex'), offsets: 'normalized_semantic_text; raw preserved separately',
    limitations: 'Not browser rendering or table/OCR validation; script/style/template/noscript/nav/header/footer/aside omitted; whitespace normalized' } };
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(hash, entry); return entry;
}

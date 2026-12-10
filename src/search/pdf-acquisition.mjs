import { readFile, mkdir, writeFile, rename, rm, realpath, lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { sha256, within } from '../core/identity.mjs';
import { withOutboundHttpPermit, noteHostRateLimit } from './public-literature.mjs';
import { isSafePublicUrl } from './parallel-mcp.mjs';
import { sanitizeDiagnosticUrl } from './federated-search.mjs';
import { sanitizeExtractedText } from './html-evidence.mjs';

const exec = promisify(execFile);
const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const pdfExtractionCache = new Map();
export function clearPdfExtractionCache() { pdfExtractionCache.clear(); }

function formatPagedPdfText(rawPages, totalPages, maxChars = 180000) {
  const parts = [];
  let total = 0;
  let truncated = false;
  for (let i = 0; i < rawPages.length; i++) {
    const cleaned = sanitizeExtractedText(rawPages[i]);
    if (!cleaned) continue;
    const prefix = `[Page ${i + 1}/${totalPages || rawPages.length}]\n`;
    const remain = maxChars - total - prefix.length;
    if (remain <= 0) {
      truncated = true;
      break;
    }
    const piece = cleaned.length > remain ? cleaned.slice(0, remain) : cleaned;
    if (cleaned.length > remain) truncated = true;
    parts.push(prefix + piece);
    total += prefix.length + piece.length + 2;
  }
  return { text: parts.join('\n\n'), truncated };
}

export async function inspectPdf(path, { maxExtractChars = 180000 } = {}) {
  const bytes = await readFile(path);
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF magic');
  const fileSha = sha256(bytes);
  let pages = NaN;
  let pageCounter = 'pdfinfo';
  let pdfTitle = null;
  try {
    const { stdout } = await exec('pdfinfo', [path], { timeout: 10000, maxBuffer: 1048576 });
    pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1]);
    const rawTitle = /^Title:\s+(.+)$/m.exec(stdout)?.[1]?.trim();
    if (rawTitle && !/^(?:untitled|microsoft\s+word|acrobat)/i.test(rawTitle)) pdfTitle = rawTitle.slice(0, 240);
  } catch {
    pages = NaN;
  }
  if (!Number.isSafeInteger(pages) || pages < 1) {
    const fitzCount = (await exec('python3', ['-I', '-c', 'import sys, fitz; d = fitz.open(sys.argv[1]); print(len(d))', path], { timeout: 10000, maxBuffer: 1048576 })).stdout.trim();
    pages = Number(fitzCount);
    pageCounter = 'pymupdf';
  }
  if (!Number.isSafeInteger(pages) || pages < 1) throw new Error('Cannot verify PDF page count');

  const cached = pdfExtractionCache.get(fileSha);
  if (cached) {
    return { path, bytes: bytes.length, sha256: fileSha, pages, page_counter: pageCounter, ...cached };
  }

  let extractedText = '';
  let truncated = false;
  let extractor = 'pdftotext';
  let header = '';
  try {
    const { stdout } = await exec('pdftotext', ['-layout', path, '-'], { timeout: 12000, maxBuffer: 16 * 1024 * 1024 });
    const rawPages = String(stdout ?? '').split('\f');
    if (rawPages.length > pages && rawPages.at(-1)?.trim() === '') rawPages.pop();
    const formatted = formatPagedPdfText(rawPages, pages, maxExtractChars);
    extractedText = formatted.text;
    truncated = formatted.truncated;
    header = sanitizeExtractedText(rawPages.slice(0, 2).join('\n')).slice(0, 2000);
  } catch {
    extractedText = '';
  }

  if (extractedText.replace(/\s+/g, '').length < 100) {
    extractor = 'pymupdf';
    try {
      const pyScript = 'import sys, json, fitz; d = fitz.open(sys.argv[1]); print(json.dumps([p.get_text("text") or "" for p in d], ensure_ascii=False))';
      const { stdout } = await exec('python3', ['-I', '-c', pyScript, path], { timeout: 12000, maxBuffer: 16 * 1024 * 1024 });
      const rawPages = JSON.parse(stdout);
      const formatted = formatPagedPdfText(Array.isArray(rawPages) ? rawPages : [], pages, maxExtractChars);
      extractedText = formatted.text;
      truncated = formatted.truncated;
      if (!header && Array.isArray(rawPages)) header = sanitizeExtractedText(rawPages.slice(0, 2).join('\n')).slice(0, 2000);
    } catch { /* Page counting succeeds independently of text availability. */ }
  }

  const head2Pages = header || extractedText.slice(0, 2400);
  const withdrawnInHeader = /\b(?:supersed(?:ed|ing)?|withdraw(?:n|al)?|retract(?:ed|ion)?|this\s+article\s+has\s+been\s+retracted)\b/i.test(head2Pages.slice(0, 800));
  const candidates = withdrawnInHeader
    ? []
    : [...new Set((head2Pages.match(/10\.\d{4,9}\/[^\s<>()[\]]+/g) ?? []).map(s => s.replace(/[.,;)]+$/, '').toLowerCase()))];
  const headerDoi = candidates.length === 1 ? candidates[0] : null;
  const textSha = sha256(Buffer.from(extractedText));
  const cachePayload = {
    title: pdfTitle,
    extractor,
    header_text: header.slice(0, 2000),
    header_doi: headerDoi,
    candidate_dois: candidates,
    doi: headerDoi,
    text: extractedText,
    text_sha256: textSha,
    extracted_chars: extractedText.length,
    truncated,
  };
  if (pdfExtractionCache.size >= 64) pdfExtractionCache.delete(pdfExtractionCache.keys().next().value);
  pdfExtractionCache.set(fileSha, cachePayload);
  return {
    path,
    bytes: bytes.length,
    sha256: fileSha,
    pages,
    page_counter: pageCounter,
    ...cachePayload,
  };
}

export async function acquirePdf(url, directory, signal, maxBytes = 50331648, { request = fetch, maxConcurrent = 16, maxPerHost = 4 } = {}) {
  if (!isSafePublicUrl(url)) throw new Error('Refusing unsafe or non-public PDF URL');
  let currentUrl = new URL(url.trim()).href;
  let response = null;
  for (let hops = 0; hops < 10; hops++) {
    const hopHost = new URL(currentUrl).hostname;
    const stepOutcome = await withOutboundHttpPermit(async () => {
      const resp = await request(currentUrl, {
        redirect: 'manual',
        headers: {
          'user-agent': BROWSER_USER_AGENT,
          accept: 'application/pdf,application/octet-stream;q=0.9,*/*;q=0.5',
          'accept-language': 'en-US,en;q=0.9',
        },
        signal,
      });
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get('location');
        await resp.body?.cancel?.().catch(() => {});
        if (!loc) throw new Error(`PDF redirect HTTP ${resp.status} missing Location`);
        const resolvedNext = new URL(loc, currentUrl).href;
        if (!isSafePublicUrl(resolvedNext)) throw new Error('Refusing unsafe PDF redirect destination');
        return { kind: 'redirect', nextUrl: resolvedNext };
      }
      if (!resp.ok) {
        if (resp.status === 429) {
          const ra = Number(resp.headers.get('retry-after'));
          noteHostRateLimit(hopHost, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 4000);
        }
        await resp.body?.cancel?.().catch(() => {});
        const err = new Error(`PDF download HTTP ${resp.status}`);
        err.httpStatus = resp.status;
        throw err;
      }
      if (resp.url && !isSafePublicUrl(resp.url)) {
        await resp.body?.cancel?.().catch(() => {});
        throw new Error('Refusing unsafe final PDF URL');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of resp.body) {
        size += chunk.length;
        if (size > maxBytes) {
          await resp.body?.cancel?.().catch(() => {});
          throw new Error('PDF download exceeds byte limit');
        }
        chunks.push(Buffer.from(chunk));
      }
      return { kind: 'ok', bytes: Buffer.concat(chunks), finalUrl: resp.url || currentUrl };
    }, { host: hopHost, maxConcurrent, maxPerHost, signal });
    if (stepOutcome.kind === 'redirect') {
      currentUrl = stepOutcome.nextUrl;
      continue;
    }
    response = stepOutcome;
    break;
  }
  if (!response) throw new Error('PDF redirect limit exceeded');
  const { bytes, finalUrl } = response;
  const digest = sha256(bytes);
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Download is not a PDF');
  const resolvedDir = resolve(directory);
  await mkdir(resolvedDir, { recursive: true });
  const dirStat = await lstat(resolvedDir);
  if (dirStat.isSymbolicLink() || (await realpath(resolvedDir)) !== resolvedDir) {
    throw new Error('Refusing symlinked PDF acquisition directory');
  }
  const path = resolve(resolvedDir, digest + '.pdf');
  if (!within(resolvedDir, path)) throw new Error('PDF path escapes acquisition directory');
  for (const target of [path, path + '.acquisition.json']) {
    try {
      if ((await lstat(target)).isSymbolicLink()) throw new Error('Refusing symlinked PDF target file');
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPdf = `${path}.tmp-${suffix}`;
  await writeFile(tmpPdf, bytes, { mode: 0o644 });
  try { await rename(tmpPdf, path); } catch (err) { await rm(tmpPdf, { force: true }).catch(() => {}); throw err; }
  const origCleanUrl = sanitizeDiagnosticUrl(url);
  const finalCleanUrl = sanitizeDiagnosticUrl(finalUrl);
  const inspected = await inspectPdf(path);
  const { text: extractedBody, ...metaFields } = inspected;
  const identity = {
    ...metaFields,
    url: finalCleanUrl,
    urls: [...new Set([origCleanUrl, finalCleanUrl].filter(Boolean))],
    original_url: origCleanUrl,
    final_url: finalCleanUrl,
    acquisition_level: extractedBody.trim().length >= 1200 ? 'open_access_pdf' : 'downloaded_pdf_header',
    provenance: 'host_download_sha256_verified',
    acquired_at: new Date().toISOString(),
  };
  const tmpMeta = `${path}.acquisition.json.tmp-${suffix}`;
  await writeFile(tmpMeta, JSON.stringify(identity, null, 2), { mode: 0o644 });
  try { await rename(tmpMeta, path + '.acquisition.json'); } catch (err) { await rm(tmpMeta, { force: true }).catch(() => {}); throw err; }
  return { ...identity, text: extractedBody };
}

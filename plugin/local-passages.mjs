/**
 * @fileoverview 本地文献已解析文本的分页、偏移、摘录定位与检索片段选择工具。
 */
import { hasSampleCounts } from './passage-link.mjs';

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'using', 'based', 'study', 'analysis']);

export function localQueryTokens(raw) {
  return (String(raw ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter(w => !STOP_WORDS.has(w));
}

export function buildLocalPassages(parsed, req = {}) {
  const pages = Array.isArray(parsed.pages) && parsed.pages.length
    ? parsed.pages
    : [{ page: 1, start: 0, end: parsed.full_text.length, text: parsed.full_text }];
  const maxChars = req.max_chars ?? 6000;
  const ctxChars = req.context_chars ?? 200;
  const pageForOffset = off => pages.find(p => off >= p.start && off < p.end)?.page ?? 1;

  if (req.quote) {
    const idx = parsed.full_text.indexOf(req.quote);
    if (idx < 0) return { passages: [], status: 'quote_not_found', next: null };
    const end = idx + req.quote.length;
    const pdfPage = pageForOffset(idx);
    return {
      status: 'ready',
      next: null,
      passages: [{
        passage_id: `loc:${pdfPage}:${idx}:${end}`,
        section: `Page ${pdfPage}`,
        text: req.quote.slice(0, maxChars),
        start: idx,
        end: Math.min(end, idx + maxChars),
        offset_unit: 'utf16',
        pdf_page: pdfPage,
        pdf_page_end: pageForOffset(Math.max(idx, end - 1)),
        context_before: parsed.full_text.slice(Math.max(0, idx - ctxChars), idx),
        context_after: parsed.full_text.slice(end, end + ctxChars),
      }],
    };
  }

  if (Number.isSafeInteger(req.offset)) {
    if (req.offset < 0 || req.offset >= parsed.full_text.length) return { passages: [], status: 'offset_out_of_range', next: null };
    const slice = parsed.full_text.slice(req.offset, req.offset + maxChars);
    const end = req.offset + slice.length;
    const pdfPage = pageForOffset(req.offset);
    return {
      status: 'ready',
      next: end < parsed.full_text.length ? { offset: end, max_chars: maxChars, reason: 'more_text' } : null,
      passages: [{
        passage_id: `loc:${pdfPage}:${req.offset}:${end}`,
        section: `Page ${pdfPage}`,
        text: slice,
        start: req.offset,
        end,
        offset_unit: 'utf16',
        pdf_page: pdfPage,
        pdf_page_end: pageForOffset(Math.max(req.offset, end - 1)),
        context_before: parsed.full_text.slice(Math.max(0, req.offset - ctxChars), req.offset),
        context_after: parsed.full_text.slice(end, end + ctxChars),
      }],
    };
  }

  if (Array.isArray(req.pages) && req.pages.length) {
    const picked = [];
    let used = 0;
    for (const pNum of req.pages) {
      const pg = pages.find(p => p.page === pNum);
      if (!pg) continue;
      const allow = Math.min(pg.text.length, maxChars - used);
      if (allow <= 0) break;
      picked.push({
        passage_id: `loc:${pg.page}:${pg.start}:${pg.start + allow}`,
        section: `Page ${pg.page}`,
        text: pg.text.slice(0, allow),
        start: pg.start,
        end: pg.start + allow,
        offset_unit: 'utf16',
        pdf_page: pg.page,
        pdf_page_end: pg.page,
        context_before: '',
        context_after: '',
        truncated: allow < pg.text.length,
      });
      used += allow;
    }
    return { status: picked.length ? 'ready' : 'page_unavailable', passages: picked, next: null };
  }

  const qTerms = localQueryTokens(req.query);
  const qualTerms = localQueryTokens(req.qualifier_query);
  if (qTerms.length || qualTerms.length) {
    const blocks = (parsed.blocks?.length ? parsed.blocks : pages).filter(b => typeof b.text === 'string' && b.text.trim());
    const ranked = blocks.map(b => {
      const words = new Set(localQueryTokens(b.text));
      let fScore = 0;
      let qScore = 0;
      for (const t of qTerms) if (words.has(t)) fScore++;
      for (const t of qualTerms) if (words.has(t)) qScore++;
      const roles = [];
      if (fScore > 0) roles.push('finding');
      if (qScore > 0) roles.push('qualifier');
      if ((fScore > 0 || qScore > 0) && hasSampleCounts(b.text)) roles.push('design_context');
      return { b, score: fScore * 2 + qScore * 2.2, roles };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score);

    const passages = [];
    let used = 0;
    for (const { b, roles } of ranked) {
      if (passages.length >= 6 || used >= maxChars) break;
      const txt = b.text.slice(0, maxChars - used);
      const pdfPage = b.page ?? pageForOffset(b.start);
      passages.push({
        passage_id: `loc:${pdfPage}:${b.start}:${b.start + txt.length}`,
        section: `Page ${pdfPage}`,
        text: txt,
        start: b.start,
        end: b.start + txt.length,
        offset_unit: 'utf16',
        pdf_page: pdfPage,
        pdf_page_end: pdfPage,
        search_roles: roles,
        context_before: parsed.full_text.slice(Math.max(0, b.start - ctxChars), b.start),
        context_after: parsed.full_text.slice(b.start + txt.length, b.start + txt.length + ctxChars),
      });
      used += txt.length;
    }
    if (passages.length) return { status: 'ready', passages, next: null };
  }

  const slice = parsed.full_text.slice(0, maxChars);
  return {
    status: 'ready',
    next: slice.length < parsed.full_text.length ? { offset: slice.length, max_chars: maxChars, reason: 'more_text' } : null,
    passages: [{
      passage_id: `loc:1:0:${slice.length}`,
      section: 'Page 1',
      text: slice,
      start: 0,
      end: slice.length,
      offset_unit: 'utf16',
      pdf_page: 1,
      pdf_page_end: pageForOffset(Math.max(0, slice.length - 1)),
      context_before: '',
      context_after: parsed.full_text.slice(slice.length, slice.length + ctxChars),
    }],
  };
}

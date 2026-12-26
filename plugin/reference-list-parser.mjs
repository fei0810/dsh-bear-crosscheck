/**
 * @fileoverview 结构化纯文本参考文献解析与 DOI 补齐格式化（Word / EndNote / Vancouver / APA / 国标 GB/T 7714）。
 *
 * 隐私安全红线：
 *   1. 显式 `sourceFormat === 'references'`；或
 *   2. 位于独立 `References / Bibliography / 参考文献` 标题行之后；或
 *   3. `sourceFormat === 'auto'` 且整段非空行均为携带明确出版定位符（如 `[J]/[C]`、卷期页码 `596(7873): 583-589`、`pp. 12-34`）的编号引文行。
 * 普通 Markdown 正文编号列表（如 `1. Smith et al. (2025). Our unpublished pilot cohort...`）绝不会被误判为可外发题名。
 */

const cleanText = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const REF_HEADING_RE = /^\s*(?:#{1,6}\s*|\*{1,2})?(?:references|bibliography|works cited|literature cited|参考文献|引用文献)(?:\*{1,2})?\s*[:：]?\s*$/iu;
const NUMBERED_PREFIX_RE = /^\s*(?:\[(\d{1,3})\]|(\d{1,3})[.)]\s+|[-•]\s+)/u;
const GBT_TAG_RE = /\[(?:J|C|M|D|R|N|S|P|G|Z|EB\/OL|J\/OL|C\/OL)\]/iu;
const VOL_PAGE_LOCATOR_RE = /(?:\b\d{1,4}\s*(?:\([A-Za-z0-9\s-]{1,12}\))?\s*[:：,]\s*(?:e?\d{1,6}\s*[–—-]\s*e?\d{1,6}|e\d{4,8}\b|[A-Z]?\d{3,6}\b)|\bpp?\.\s*\d{1,5}\s*[–—-]\s*\d{1,5}\b|\bvol\.?\s*\d{1,4}\b|(?:19|20)\d{2}\s*[;,，]\s*\d{1,4}\s*(?:\(\d{1,4}\))?\s*[:：]\s*\d{1,5})/iu;
const YEAR_TOKEN_RE = /\b((?:19|20)\d{2})[a-z]?\b/u;

export function hasBibliographicLocator(line) {
  const s = cleanText(line);
  return GBT_TAG_RE.test(s) || VOL_PAGE_LOCATOR_RE.test(s);
}

/**
 * 判断纯文本草稿中的某几行是否属于可安全走外部题名验真的参考文献区。
 * 返回允许无 ID 题名核验的行号集合（基于非空行索引）。
 */
export function detectSafeReferenceLineIndices(rawText, sourceFormat = 'auto') {
  const rawLines = String(rawText ?? '').split(/\r?\n/);
  const nonEmpty = [];
  let seenRefHeading = false;
  const afterHeadingIndices = new Set();

  for (const raw of rawLines) {
    const trimmed = cleanText(raw);
    if (!trimmed) continue;
    if (REF_HEADING_RE.test(trimmed)) {
      seenRefHeading = true;
      continue;
    }
    const idx = nonEmpty.length;
    nonEmpty.push(trimmed);
    if (seenRefHeading) afterHeadingIndices.add(idx);
  }

  if (!nonEmpty.length) return { lines: nonEmpty, safeIndices: new Set(), isPureReferenceList: false };

  if (sourceFormat === 'references') {
    return {
      lines: nonEmpty,
      safeIndices: new Set(nonEmpty.map((_, i) => i)),
      isPureReferenceList: true,
    };
  }

  if (seenRefHeading && afterHeadingIndices.size > 0) {
    return {
      lines: nonEmpty,
      safeIndices: afterHeadingIndices,
      isPureReferenceList: afterHeadingIndices.size === nonEmpty.length,
    };
  }

  // Only in 'auto' mode: if ALL lines look like structured bibliographic citations (with GB/T tags or volume:page locators)
  if (sourceFormat === 'auto') {
    const structuredCount = nonEmpty.filter(l => hasBibliographicLocator(l) && YEAR_TOKEN_RE.test(l)).length;
    if (structuredCount === nonEmpty.length && nonEmpty.length >= 1) {
      return {
        lines: nonEmpty,
        safeIndices: new Set(nonEmpty.map((_, i) => i)),
        isPureReferenceList: true,
      };
    }
  }

  return { lines: nonEmpty, safeIndices: new Set(), isPureReferenceList: false };
}

/**
 * 从单行规范参考文献（GB/T 7714、APA、Vancouver/Nature/AMA）中解析编号、作者、年份、题名、期刊与卷期页码。
 */
export function parseStructuredReferenceLine(rawLine, fallbackIndex = 1) {
  const full = cleanText(rawLine);
  const numMatch = NUMBERED_PREFIX_RE.exec(full);
  const refNumber = numMatch ? Number(numMatch[1] || numMatch[2] || fallbackIndex) : fallbackIndex;
  const body = cleanText(full.slice(numMatch ? numMatch[0].length : 0))
    .replace(/\s*(?:https?:\/\/(?:dx\.)?doi\.org\/\S+|doi\s*[:：]\s*10\.\S+)\s*\.?$/iu, '')
    .trim();

  const yearMatch = YEAR_TOKEN_RE.exec(body);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  let author = '';
  let title = '';
  let venue = '';
  const extraFields = {};

  // Extract volume(issue): pages when present
  const volPage = /\b(\d{1,4})\s*(?:\(([^)]{1,12})\))?\s*[:：,]\s*(e?\d{1,6}\s*[–—-]\s*e?\d{1,6}|e\d{4,8})\b/u.exec(body);
  if (volPage) {
    extraFields.volume = volPage[1];
    if (volPage[2]) extraFields.number = cleanText(volPage[2]);
    extraFields.pages = volPage[3].replace(/[–—]/gu, '--').replace(/\s+/g, '');
  }

  // Case 1: GB/T 7714 style: Author. Title[J]. Journal, Year, Vol(Issue): Pages.
  const gbtMatch = /^([^.。]+)[.。]\s*(.+?)\s*\[(J|C|M|D|R|N|S|P|EB\/OL|J\/OL)\]\s*[.。,，]?\s*([^,，.。;；\d]+)?/iu.exec(body);
  if (gbtMatch) {
    author = cleanText(gbtMatch[1]);
    title = cleanText(gbtMatch[2]);
    venue = cleanText(gbtMatch[4] || '');
  }

  // Case 2: APA style: Author, A. B., & Author, C. D. (2021). Title of the article. Journal Name, 30(2), 10-20.
  if (!title) {
    const apaMatch = /^(.+?)\s*\(((?:19|20)\d{2})[a-z]?\)\s*[.。]\s*([^.。?!？！]+[.?!？！]?)\s*(?:[.。]\s*)?([^,，;；:\d(]{2,100})?/u.exec(body);
    if (apaMatch) {
      author = cleanText(apaMatch[1]).replace(/[.,，]+$/, '');
      title = cleanText(apaMatch[3]).replace(/[.。]+$/, '');
      venue = cleanText(apaMatch[4] || '').replace(/[.。,，]+$/, '');
    }
  }

  // Case 3: Quoted title: Author. "Title of paper." Journal ...
  if (!title) {
    const qMatch = /^([^"“「《]{2,120}?)[.,，:：\s]+["“「《]([^"”」》]{8,240})["”」》]\s*[.,，]?\s*([^,，;；:\d(]{2,100})?/u.exec(body);
    if (qMatch) {
      author = cleanText(qMatch[1]).replace(/\(\d{4}\)/, '').replace(/[.,，]+$/, '');
      title = cleanText(qMatch[2]).replace(/[.。]+$/, '');
      venue = cleanText(qMatch[3] || '').replace(/[.。,，]+$/, '');
    }
  }

  // Case 4: Vancouver / Nature / Cell / AMA style: Author A, Author B, et al. Title of the paper. Journal Name. 2021;596(7873):583-589.
  if (!title) {
    const parts = body.split(/(?:\.\s+|。\s*)/u).map(s => cleanText(s)).filter(Boolean);
    if (parts.length >= 2) {
      author = parts[0].replace(/[.,，]+$/, '');
      // Find first segment that is not purely a year/volume locator and has >= 3 words or >= 6 CJK chars
      const candIdx = parts.findIndex((seg, idx) => idx >= 1 && (seg.split(/\s+/).length >= 3 || /[\u4e00-\u9fff]{5,}/u.test(seg)) && !/^(?:19|20)\d{2}\b/.test(seg));
      if (candIdx >= 1) {
        title = parts[candIdx].replace(/[.。]+$/, '');
        const afterSeg = parts[candIdx + 1] || '';
        const venueClean = afterSeg.split(/[;,，:：]|\b(?:19|20)\d{2}\b/u)[0];
        if (venueClean && /[A-Za-z\u4e00-\u9fff]{2,}/u.test(venueClean)) {
          venue = cleanText(venueClean).replace(/[.。]+$/, '');
        }
      }
    }
  }

  // Extract first author token gracefully for both Western and Chinese names ("张三, 李四" -> "张三")
  const cleanAuthor = author.replace(/\s*(?:等|et\.?\s*al\.?)\s*$/iu, '').trim();
  const cjkAuthor = /^([\u4e00-\u9fff]{2,4})(?:[,，、\s]|$)/u.exec(cleanAuthor)?.[1] || '';

  return {
    refNumber,
    key: `ref_${refNumber}`,
    author: cleanAuthor || cjkAuthor,
    year,
    title: title.slice(0, 240),
    venue: venue.slice(0, 120),
    extraFields,
  };
}

/**
 * 为已核验的参考文献生成「补齐官方 DOI 的规范纯文本引文」（方便 Word / 飞书用户直接粘贴回文末）。
 */
export function formatCompletedReferenceLine(item, index = 0) {
  const c = item?.canonical;
  if (!c || item.status === 'retracted' || item.status === 'fabricated_doi') return '';
  const num = /^ref_(\d+)$/i.exec(item.key)?.[1] || String(index + 1);
  const authors = Array.isArray(c.authors) && c.authors.length
    ? (c.authors.length > 3 ? `${c.authors.slice(0, 3).join(', ')}, et al.` : c.authors.join(', '))
    : (item.claimed?.author || '');
  const title = cleanText(c.title || item.claimed?.title || '').replace(/[.。]+$/, '');
  const venue = cleanText(c.venue || '');
  const year = c.year || item.claimed?.year || '';
  const doi = cleanText(c.doi || '');
  const core = [
    `[${num}]`,
    authors ? `${authors}.` : '',
    title ? `${title}.` : '',
    venue ? `${venue}${year ? `, ${year}` : ''}.` : (year ? `${year}.` : ''),
    doi ? `https://doi.org/${doi}` : (c.url || ''),
  ].filter(Boolean).join(' ');
  return core;
}

// PMC article pages expose native fragment IDs on nested <section> elements.
// Keep offsets in the same projected text we search, including across nested sections and tables.
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', minus: '−', plusmn: '±', times: '×', asymp: '≈', sigma: 'σ' };

function decodeEntities(raw) {
  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, code) => {
    if (!code.startsWith('#')) return entities[code] ?? original;
    const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : original;
  });
}

function visibleText(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<\/(?:td|th)>\s*<(?:td|th)\b[^>]*>/gi, ' | ')
      .replace(/<\/(?:td|th)>/gi, ' ')
      .replace(/<(?:caption|tfoot)\b[^>]*>/gi, '\n')
      .replace(/<\/(?:tr|caption|thead|tbody|tfoot)>/gi, '\n')
      .replace(/<\/(?:p|h[1-6]|div|li)>/gi, '\n\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function collectTableLocations(rawHtml, baseOffset, chunkText) {
  const locations = [];
  if (!/<table\b/i.test(rawHtml)) return locations;
  const seen = new Set();
  const tableRe = /<div\b[^>]*class=["'][^"']*table-wrap[^"']*["'][^>]*>([\s\S]*?<\/table>(?:[\s\S]{0,4000}?<div\b[^>]*class=["'][^"']*table-wrap-foot[^"']*["'][^>]*>[\s\S]*?<\/div>)?)|<table\b[^>]*>[\s\S]*?<\/table>/gi;
  let seq = 0;
  let searchFrom = 0;
  for (const m of rawHtml.matchAll(tableRe)) {
    const snippet = visibleText(m[0]);
    if (!snippet) continue;
    const probe = snippet.slice(0, Math.min(80, snippet.length));
    const at = chunkText.indexOf(probe, searchFrom);
    if (at < 0) continue;
    const start = baseOffset + at;
    const end = Math.min(baseOffset + chunkText.length, start + snippet.length);
    if (seen.has(start)) continue;
    seen.add(start);
    searchFrom = at + Math.max(1, probe.length);
    seq += 1;
    const labelMatch = /\bTable\s+[A-Za-z0-9.-]+/i.exec(snippet);
    locations.push({ label: labelMatch ? labelMatch[0] : `Table ${seq}`, start, end });
  }
  return locations;
}

export function projectPmcSections(html) {
  const match = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (!match) return null;
  const article = match[1].replace(/<(script|style|aside|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  let cursor = 0;
  let text = '';
  const stack = [];
  const sections = [];
  const tableLocations = [];
  function add(raw) {
    const frame = stack.at(-1);
    const hasTable = /<table\b/i.test(raw);
    if (!frame?.id && !hasTable) return;
    const value = visibleText(raw);
    if (!value) return;
    if (text) text += '\n\n';
    const start = text.length;
    text += value;
    const id = frame?.id ?? (raw.match(/\bid=["']([\w.:-]+)["']/i)?.[1] || 'tables');
    const title = frame?.title ?? (hasTable ? (/\bTable\s+[A-Za-z0-9.-]+/i.exec(value)?.[0] || 'Table') : null);
    sections.push({ start, end: text.length, id, ...(title ? { title } : {}) });
    if (hasTable) tableLocations.push(...collectTableLocations(raw, start, value));
  }
  for (const tag of article.matchAll(/<\/?section\b[^>]*>/gi)) {
    add(article.slice(cursor, tag.index));
    if (tag[0][1] === '/') {
      stack.pop();
    } else {
      const id = tag[0].match(/\s+id=["']([\w.:-]+)["']/i)?.[1] ?? stack.at(-1)?.id;
      const headSlice = article.slice(tag.index + tag[0].length, tag.index + tag[0].length + 600);
      const beforeNested = headSlice.split(/<\/?section\b/i)[0] ?? headSlice;
      const hMatch = beforeNested.match(/^\s*<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
      const rawTitle = hMatch ? visibleText(hMatch[1]).replace(/\s+/g, ' ').trim() : '';
      const title = rawTitle ? (rawTitle.length <= 180 ? rawTitle : rawTitle.slice(0, 180).replace(/\s+\S*$/u, '') + '…') : null;
      stack.push({ id, title });
    }
    cursor = tag.index + tag[0].length;
  }
  add(article.slice(cursor));
  return sections.length ? { text, sections, ...(tableLocations.length ? { table_locations: tableLocations } : {}) } : null;
}

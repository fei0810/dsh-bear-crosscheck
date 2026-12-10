// PMC article pages expose native fragment IDs on nested <section> elements.
// Keep offsets in the same projected text we search, including across nested sections.
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', minus: '−', plusmn: '±', times: '×', asymp: '≈', sigma: 'σ' };

function visibleText(html) {
  return html.replace(/<\/(?:p|h[1-6]|tr|div|li)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, code) => {
      if (!code.startsWith('#')) return entities[code] ?? original;
      const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : original;
    }).replace(/[^\S\n]+/gu, ' ').replace(/\s*\n\s*/g, '\n\n').trim();
}

export function projectPmcSections(html) {
  const match = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (!match) return null;
  const article = match[1].replace(/<(script|style|aside|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  let cursor = 0, text = '';
  const stack = [], sections = [];
  function add(raw) {
    const frame = stack.at(-1);
    if (!frame?.id) return;
    const value = visibleText(raw);
    if (!value) return;
    if (text) text += '\n\n';
    const start = text.length;
    text += value;
    sections.push({ start, end: text.length, id: frame.id, ...(frame.title ? { title: frame.title } : {}) });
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
  return sections.length ? { text, sections } : null;
}

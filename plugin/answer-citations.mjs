// Use only tool results in this request's own history. This also works after a resumed turn.
function locatedCards(messages) {
  const readCalls = new Set();
  const cards = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block.type === 'tool-call' && block.name === 'bear_read') readCalls.add(block.id);
      }
    } else if (message.role === 'tool' && readCalls.delete(message.toolCallId) && !message.isError) {
      for (const block of message.content ?? []) {
        if (block.type !== 'text' || block.text.length > 24000) continue;
        let result;
        try { result = JSON.parse(block.text); } catch { continue; }
        if (!['ready', 'partial'].includes(result?.status) || !Array.isArray(result.evidence_cards)) continue;
        for (const card of result.evidence_cards) {
          if (!card?.open_url || !['full_text', 'excerpt'].includes(card.read_scope)) continue;
          let url;
          try { url = new URL(card.open_url); } catch { continue; }
          if (url.protocol !== 'https:' || !url.hash || url.username || url.password || /[<>\s]/u.test(card.open_url)) continue;
          if (typeof card.quote === 'string' && card.quote.trim()) {
            cards.push({ url: card.open_url, page: card.page, quote: card.quote });
          } else if (card.excerpts && typeof card.excerpts === 'object' && !Array.isArray(card.excerpts)) {
            for (const [, excerpt] of Object.entries(card.excerpts)) {
              if (typeof excerpt === 'string' && excerpt.trim()) {
                cards.push({ url: card.open_url, page: card.page, quote: excerpt });
              }
            }
          }
          if (typeof card.tail_quote === 'string' && card.tail_quote.trim()) {
            cards.push({ url: card.open_url, page: card.page, quote: card.tail_quote });
          }
        }
      }
    }
  }
  return cards.slice(-64);
}

const words = text => [...text.normalize('NFKC').replace(/\u00ad/g, '').matchAll(/\p{Script=Han}|[\p{L}\p{N}]+/gu)]
  .map(m => ({ word: m[0].toLowerCase(), at: m.index, end: m.index + m[0].length }));

// A location is eligible only for a contiguous stretch of the quoted wording.
// Ambiguous excerpts appearing on two different pages do not acquire a guessed link.
function bestLocation(text, cards) {
  const tokens = words(text);
  if (tokens.length < 6) return;
  let best = 5, hit, ambiguous = false;
  const starts = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i].word;
    if (!starts.has(w)) starts.set(w, []);
    starts.get(w).push(i);
  }
  for (const card of cards) {
    const { tokens: source } = card;
    for (let j = 0; j <= source.length - 6; j++) {
      for (const i of starts.get(source[j].word) ?? []) {
        if (i && j && source[j-1].word === tokens[i-1].word) continue;
        let n = 1;
        while (tokens[i+n] && source[j+n]?.word === tokens[i+n].word) n++;
        if (n < 6 || n < best) continue;
        if (n === best) {
          if (hit?.url !== card.url) ambiguous = true;
          continue;
        }
        best = n;
        ambiguous = false;
        const length = Math.min(n, 24);
        const excerpt = card.normal.slice(source[j].at, source[j + length - 1].end);
        hit = { ...card, excerpt: excerpt + (length < n ? '…' : '') };
      }
    }
  }
  return ambiguous ? undefined : hit;
}

function markdownLabel(text) {
  return text.replace(/\s+/g, ' ').replace(/[\\[\]*_`<>]/g, '\\$&');
}

export function missingCitations(answer, cards) {
  // Match actual quotations, including Markdown block quotes. Never infer a source from a page number alone.
  const prepared = cards.map(card => {
    const normal = card.quote.normalize('NFKC').replace(/\u00ad/g, '');
    return { ...card, normal, tokens: words(normal) };
  });
  const missing = new Map();
  const lines = answer.split(/\n/);
  for (const [index, line] of lines.entries()) {
    const quotes = [...line.matchAll(/“([^”]{12,1800})”|"([^"\n]{12,1800})"|「([^」]{12,1800})」/gu)].map(m => m[1] ?? m[2] ?? m[3]);
    if (!quotes.length && /^\s*>/.test(line)) quotes.push(line.slice(line.indexOf('>') + 1, 1801));
    for (const quote of quotes) {
      const hit = bestLocation(quote, prepared);
      if (!hit || missing.has(hit.url)) continue;
      // A link elsewhere (for instance alongside a different quote) may point to the right
      // paper but still leave this quote unattributed. Allow a separate immediate citation line.
      const following = lines.slice(index + 1, index + 4).find(s => s.trim()) ?? '';
      const attribution = /^(?:>\s*)?(?:[（(\[—–-]|见|位置|出处|来源|https?:)/u.test(following.trim()) ? following : '';
      const previous = lines.slice(Math.max(0, index - 3), index).reverse().find(s => s.trim()) ?? '';
      const introduction = /[:：]\s*$/.test(previous) ? previous : '';
      const here = [introduction, line, attribution].join('\n');
      if (here.includes(hit.url) && !/[0-9]/.test(here[here.indexOf(hit.url) + hit.url.length] ?? '')) continue;
      const label = markdownLabel(hit.excerpt) + (Number.isInteger(hit.page) ? ' · PDF p. ' + hit.page : '');
      missing.set(hit.url, '[' + label + '](<' + hit.url + '>)');
    }
  }
  return [...missing.values()].join('\n\n');
}

async function* appendLocations(stream, cards) {
  let text = '', lastIndex = -1, sawTool = false;
  for await (const chunk of stream) {
    if (Number.isInteger(chunk.index)) lastIndex = Math.max(lastIndex, chunk.index);
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') sawTool = true;
    if (chunk.type === 'block-end') {
      if (chunk.block.type === 'tool-call') sawTool = true;
      if (chunk.block.type === 'text' && text.length < 64000) text += chunk.block.text + '\n';
    }
    if (chunk.type === 'finish' && chunk.reason.kind === 'stop' && !sawTool && text.length < 64000 && !/^\s*(?:[\[{]\s*["{\]]|```)/.test(text)) {
      const links = missingCitations(text, cards);
      if (links) {
        const index = lastIndex + 1;
        const suffix = '\n\n' + links;
        yield { type: 'block-start', index, blockType: 'text' };
        yield { type: 'text-delta', index, text: suffix };
        yield { type: 'block-end', index, block: { type: 'text', text: suffix } };
      }
    }
    yield chunk;
  }
}

// Only the immediately preceding, sole tool call may finish a standalone
// manuscript check. An auxiliary request or a new user message stays with DSH.
function terminalReview(messages) {
  const result = messages.at(-1), request = messages.at(-2);
  if (result?.role !== 'tool' || result.isError || request?.role !== 'assistant') return null;
  const calls = request.content?.filter(block => block.type === 'tool-call');
  if (calls?.length !== 1 || calls[0].name !== 'bear_review' || calls[0].id !== result.toolCallId) return null;
  try {
    const card = JSON.parse(result.content.find(block => block.type === 'text').text);
    if (card.ok && card.done === true && card.format === 'crosscheck.review.v1' && card.items?.length) return card;
  } catch { /* Older or truncated results use the normal host flow. */ }
  return null;
}

async function* renderReview(card) {
  const text = card.items.map(item => {
    const sentence = item.revision || '待核实：' + item.reason;
    const sources = item.evidence.map(ref => {
      const isHttps = typeof ref.url === 'string' && ref.url.startsWith('https://');
      const srcTag = isHttps
        ? `[${ref.layout === 'region' ? '打开原页区域' : '原文出处'}](<${ref.url}>)`
        : `（本地文献库${ref.page ? ` · 第 ${ref.page} 页` : ''}）`;
      return ref.layout === 'region' ? srcTag : `> ${ref.quote}\n\n${srcTag}`;
    });
    return [sentence, ...sources].join('\n\n');
  }).join('\n\n');
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

export function citationStream(options, next) {
  if (!options.sessionId || options.purpose || !options.toolHistory || !Array.isArray(options.messages)) return next();
  const review = terminalReview(options.messages);
  if (review && !options.signal?.aborted) return renderReview(review);
  const stream = next();
  const cards = locatedCards(options.messages);
  return cards.length ? appendLocations(stream, cards) : stream;
}

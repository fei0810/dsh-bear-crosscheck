// Stable excerpt indices for one immutable reader card. Splitting never
// reconstructs words outside that card or silently joins separate sentences.
export function reviewExcerpts(text) {
  const spans = [];
  for (const paragraph of text.trim().split(/\n\s*\n|(?<=[.!?。！？])\s+(?=[A-Z\p{Script=Han}])/u)) {
    let rest = paragraph.replace(/\s+/gu, ' ').trim();
    while (rest.length > 360) {
      const boundary = rest.lastIndexOf(' ', 350);
      const cut = boundary > 180 ? boundary : 350;
      spans.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) spans.push(rest);
  }
  return spans;
}

// Surface candidate pairs, not semantic judgments. Require the same report
// phrase and a second, shared stretch of context at different paper locations.
export function numericComparisons(cards) {
  const candidates = [], reports = new Map();
  for (const card of cards) {
    if (!card.evidence_id || !card.open_url) continue;
    const version = card.open_url.split('#')[0];
    for (const [i, quote] of reviewExcerpts(card.quote).entries()) {
      const words = quote.toLowerCase().match(/[a-z]+(?:-[a-z]+)*|\d+(?:\.\d+)?/gu) ?? [];
      for (let n = 8; n < words.length; n++) {
        if (!/^\d+\.\d+$/u.test(words[n])) continue;
        const phrase = words.slice(n - 3, n);
        if (!phrase.every(w => /^[a-z]/u.test(w))) continue;
        const key = JSON.stringify([version, ...phrase]);
        const context = new Set();
        for (let j = 0; j + 5 <= n - 3; j++) {
          const chunk = words.slice(j, j + 5);
          if (chunk.some(w => w.length >= 5)) context.add(chunk.join(' '));
        }
        const ref = { id: card.evidence_id + '.' + (i + 1), value: words[n] };
        const previous = reports.get(key) ?? [];
        for (const entry of previous) {
          if (entry.ref.value === ref.value || entry.location === card.open_url ||
              ![...context].some(v => entry.context.has(v))) continue;
          candidates.push({ phrase: phrase.join(' '), version, reports: [entry.ref, ref] });
          if (candidates.length >= 6) return candidates;
        }
        previous.push({ ref, context, location: card.open_url });
        reports.set(key, previous);
      }
    }
  }
  return candidates;
}

// A detailed sentence may spell out two different speedups after a summary
// grouped the baselines. Only use explicit result/comparator pairs in one
// cited passage. Other metrics, scopes and unmentioned baselines stay free.
export function checkBaselineFactors(revision, refs) {
  const factor = /(\d+(?:\.\d+)?)\s*(?:×|倍|x\b|times\b|[- ]fold\b)/giu;
  if (!Array.from(revision.matchAll(factor)).length) return null;
  // PDF extraction can drop × and split an end-to-end modifier.
  const comparison = /\b(\d+(?:\.\d+)?)\s*(?:[×x]\s*)?(?:end[-\s]+to[-\s]+end\s+)?(?:speed[- ]?up|faster)\s+(?:compared (?:to|with)|over|than|versus)\s+([A-Z][\w-]*)/gu;
  for (const ref of refs) {
    const pairs = Array.from(ref.quote.matchAll(comparison), m => ({ name: m[2].toLowerCase(), value: m[1] }));
    if (new Set(pairs.map(p => p.name)).size < 2 || new Set(pairs.map(p => p.value)).size < 2) continue;
    const clauses = revision.toLowerCase().split(/[，,；;。！？]|\band\b|而(?:相对|对比)?/u);
    for (const clause of clauses) {
      const words = clause.match(/[a-z][\w-]*/gu) ?? [];
      const named = pairs.filter(p => words.includes(p.name));
      if (!named.length) continue;
      const values = Array.from(clause.matchAll(factor), m => m[1]);
      if (new Set(named.map(p => p.value)).size > 1 || !named.every(p => values.includes(p.value)))
        return 'Put each requested baseline and its own factor in a separate clause: ' +
          pairs.map(p => p.name + ' ' + p.value + '×').join(', ') + '. Omit unrelated comparisons.';
    }
  }
  return null;
}

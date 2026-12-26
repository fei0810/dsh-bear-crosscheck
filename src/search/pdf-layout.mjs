// PDF text items expose a baseline, glyph size and advance in page points.
// Attach only an unambiguous adjacent script. Stacked or unmappable notation
// keeps its geometry for a visual check instead of becoming a plain quotation.
const digits = '0123456789+-−=()';
const sub = new Map([...digits + 'aehijklmnoprstuvx'].map((c, i) =>
  [c, [...'₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'][i]]));
const sup = new Map([...digits + 'in'].map((c, i) =>
  [c, [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ⁱⁿ'][i]]));

export function attachScript(base, item) {
  if (!base || !base.bbox || !item.bbox || base.unsafe || item.unsafe) return false;
  const h = base.height, shift = item.y - base.y, gap = item.x - base.right;
  if (item.height > h * .88 || Math.abs(shift) < h * .1 || Math.abs(shift) > h * .85 ||
      gap > h * .25 || item.right < base.x) return false;
  // An upper and lower index sharing the same advance cannot be serialized
  // into one reading order. Keep both in the same region.
  if (gap < -h * .2) {
    base.unsafe = true;
    item.unsafe = true;
    return false;
  }
  const alphabet = shift < 0 ? sub : sup;
  const chars = [...item.text].map(c => alphabet.get(c));
  base.unsafe = !chars.every(Boolean) || (base.scriptShift !== undefined && Math.abs(shift - base.scriptShift) > h * .18);
  base.text += base.unsafe ? item.text : chars.join('');
  base.scriptShift = shift;
  base.right = Math.max(base.right, item.right);
  base.bbox = [Math.min(base.bbox[0], item.bbox[0]), Math.min(base.bbox[1], item.bbox[1]),
    Math.max(base.bbox[2], item.bbox[2]), Math.max(base.bbox[3], item.bbox[3])];
  base.last = item.last;
  return true;
}

export function splitVisualRuns(items) {
  const parts = [];
  for (const item of items) {
    const prior = parts.at(-1)?.at(-1);
    // A column gutter, a distant table cell, or a jump in drawing order.
    if (!prior || item.x - prior.right > Math.max(prior.height, item.height) ||
        item.first !== prior.last + 1) parts.push([]);
    parts.at(-1).push(item);
  }
  return parts;
}

const STAT_CELL_RE = /^(?:(?:[nN]\s*[=:]\s*|[pPzZtTfFrRdD]\s*[<≤>≥=]\s*|(?:BF|HR|OR|RR|SD|SE|SEM|IQR|CI|CV|R2|R²|df)\s*[=:]?\s*)?[+-−]?\d[\d,]*(?:\.\d+)?%?(?:\s*(?:±|\+\/-|[–—−-]|to|vs\.?|\/)\s*[+-−]?\d[\d,]*(?:\.\d+)?%?)*(?:\s*\([^()]{1,36}\))?|[nN]\s*[=:]\s*[\p{L}\p{N}_-]+|[\p{L}]{1,6}\s*[=<>≤≥±]\s*[\p{L}\p{N}.%+-]+)$/iu;

export function isStatisticalTableCell(text) {
  const trimmed = String(text ?? '').trim();
  return Boolean(trimmed && trimmed.length <= 64 && STAT_CELL_RE.test(trimmed));
}

export function readableRun(items, text) {
  const base = items.reduce((a, b) => a.height >= b.height ? a : b);
  const geometrySafe = items.every((item, i) => !item.unsafe && item.bbox &&
    Math.abs(item.y - base.y) <= Math.max(.65, base.height * .09) &&
    (!i || item.x >= items[i - 1].right - base.height * .16)) &&
    !/[\uFFFD\uE000-\uF8FF]/u.test(text) &&
    !/[∫∑∏√⎧⎨⎩]/u.test(text);
  if (!geometrySafe) return false;
  if (isStatisticalTableCell(text)) return true;
  if (/\b(?:n|p|r2|r²|bf|hr|or|rr|ci|sd|se|sem|cv)\s*[=<>≤≥:]/i.test(text) && /\d/.test(text)) return true;
  // Isolated mathematical rows can encode fractions, paired scripts and limits
  // by vertical position alone. Keep them available as a page region.
  return (/\p{L}{3,}/u.test(text) || /\p{Script=Han}{2}/u.test(text)) &&
    (!/[=±≤≥]/u.test(text) || (text.match(/\p{L}{3,}/gu) ?? []).length >= 2);
}

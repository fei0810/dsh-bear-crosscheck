/**
 * @fileoverview 张冠李戴联审前的缺失摘要批量补齐（PubMed efetch / Europe PMC）。
 *
 * 仅在草稿包含单一引文的正文引述句（soleCitation）、文献已核实且现有摘要不足 120 字时触发；
 * 全批次最多各发 1 次批量请求，补回的摘要仅用于内存态极性/主题冲突核查，不膨胀工具返回载荷。
 */
import { normalizeDoi } from '../src/search/corpus-query.mjs';
import { lookupEuropePmc } from '../src/search/public-literature.mjs';

const cleanText = s => String(s ?? '')
  .replace(/<(?:h[1-6]|title|strong|b)\b[^>]*>\s*(background|objective|objectives|methods?|results?|findings?|conclusions?|interpretation|summary)\s*:?\s*<\/(?:h[1-6]|title|strong|b)>/giu, ' $1: ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
const normPmid = raw => {
  const s = String(raw ?? '').replace(/^PMID\s*[:#]?\s*/i, '').trim();
  return /^[1-9]\d{0,8}$/.test(s) ? s : '';
};

/**
 * 筛选需要补拉摘要的核实记录（仅限存在正文单引句且摘要不足以跑极性/主题核对的文献）。
 */
export function selectCitationsNeedingAbstract(rows = [], citationContexts = new Map()) {
  const selected = [];
  for (const row of rows) {
    if (!row || row.verdict?.status !== 'verified' || !row.verdict.canonical) continue;
    const ctxs = citationContexts.get(row.entry.key);
    if (!Array.isArray(ctxs) || !ctxs.some(c => c.soleCitation)) continue;
    const existing = cleanText(row.verdict.canonical.summary || '');
    if (existing.length >= 120) continue;
    const pmid = normPmid(row.verdict.canonical.identifiers?.pmid ?? row.verdict.canonical.pmid ?? row.entry.pmid);
    const doi = normalizeDoi(row.verdict.canonical.published_doi || row.verdict.canonical.doi || row.verdict.canonical.identifiers?.doi || row.entry.doi);
    if (!pmid && !doi) continue;
    selected.push({ row, pmid, doi, existingLen: existing.length });
  }
  return selected;
}

/**
 * 对待补齐的已核实引用执行最多 1 次批量 NCBI `efetch`（按 PMID）和/或 1 次批量 Europe PMC 查询（仅针对无 PMID 的 DOI）。
 * 返回 `{ enrichedCount, providersUsed }` 并直接原地补充 `row.verdict.canonical.summary`（仅供后续张冠李戴检测）。
 */
export async function enrichMissingCitationAbstracts(targets = [], {
  fetchPubmedByPmids = null,
  lookupEuropePmcByDois = lookupEuropePmc,
  allowNcbi = true,
  allowEuropePmc = true,
  ncbiApiKey = '',
  contactEmail = '',
  signal,
  request = fetch,
  timeoutMs = 4500,
} = {}) {
  if (!Array.isArray(targets) || !targets.length || signal?.aborted) {
    return { enrichedCount: 0, providersUsed: [] };
  }
  const pmids = [...new Set(targets.map(t => t.pmid).filter(Boolean))].slice(0, 25);
  const doiOnly = [...new Set(targets.filter(t => !t.pmid && t.doi).map(t => t.doi))].slice(0, 24);
  const byPmid = new Map();
  const byDoi = new Map();
  const providersUsed = [];

  const boundedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(500, timeoutMs))])
    : AbortSignal.timeout(Math.max(500, timeoutMs));

  const tasks = [];
  if (pmids.length && allowNcbi && typeof fetchPubmedByPmids === 'function') {
    providersUsed.push('ncbi_eutils');
    tasks.push(
      fetchPubmedByPmids(pmids, { ncbiApiKey, contactEmail, signal: boundedSignal, request, timeoutMs })
        .then(hits => {
          for (const hit of Array.isArray(hits) ? hits : []) {
            const pm = normPmid(hit?.identifiers?.pmid ?? hit?.pmid);
            const sum = cleanText(hit?.summary || hit?.abstract || '');
            if (pm && sum.length >= 60) byPmid.set(pm, { summary: sum, pmid: pm, pmcid: hit?.identifiers?.pmcid || null });
          }
        })
        .catch(() => {}),
    );
  }
  if (doiOnly.length && allowEuropePmc && typeof lookupEuropePmcByDois === 'function') {
    providersUsed.push('europe_pmc');
    const doiIds = doiOnly.map(value => ({ kind: 'doi', value }));
    tasks.push(
      lookupEuropePmcByDois(doiIds, boundedSignal, request)
        .then(res => {
          for (const rec of Array.isArray(res?.records) ? res.records : []) {
            const d = normalizeDoi(rec?.doi);
            const pm = normPmid(rec?.pmid);
            const sum = cleanText(rec?.abstract || '');
            if (d && (sum.length >= 60 || pm)) byDoi.set(d, { summary: sum, pmid: pm || null, pmcid: rec?.pmcid || null });
          }
        })
        .catch(() => {}),
    );
  }
  if (!tasks.length) return { enrichedCount: 0, providersUsed };
  await Promise.all(tasks);

  // If Europe PMC resolved PMIDs for DOI-only hits that still lacked abstracts, do no more than 1 compact fallback batch.
  const newlyFoundPmids = [];
  if (allowNcbi && typeof fetchPubmedByPmids === 'function' && !boundedSignal.aborted) {
    for (const d of doiOnly) {
      const rec = byDoi.get(d);
      if (rec?.pmid && (!rec.summary || rec.summary.length < 60) && !byPmid.has(rec.pmid)) {
        newlyFoundPmids.push(rec.pmid);
      }
    }
    if (newlyFoundPmids.length) {
      if (!providersUsed.includes('ncbi_eutils')) providersUsed.push('ncbi_eutils');
      const extraHits = await fetchPubmedByPmids([...new Set(newlyFoundPmids)].slice(0, 25), {
        ncbiApiKey, contactEmail, signal: boundedSignal, request, timeoutMs,
      }).catch(() => []);
      for (const hit of Array.isArray(extraHits) ? extraHits : []) {
        const pm = normPmid(hit?.identifiers?.pmid ?? hit?.pmid);
        const sum = cleanText(hit?.summary || hit?.abstract || '');
        if (pm && sum.length >= 60) byPmid.set(pm, { summary: sum, pmid: pm, pmcid: hit?.identifiers?.pmcid || null });
      }
    }
  }

  let enrichedCount = 0;
  for (const t of targets) {
    const fromPmid = t.pmid ? byPmid.get(t.pmid) : null;
    const fromDoi = t.doi ? byDoi.get(t.doi) : null;
    const resolvedPmid = t.pmid || fromDoi?.pmid || null;
    const bestSummary = [fromPmid?.summary, fromDoi?.summary, resolvedPmid ? byPmid.get(resolvedPmid)?.summary : '']
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)[0] || '';
    if (bestSummary.length > t.existingLen && bestSummary.length >= 60) {
      t.row.verdict = {
        ...t.row.verdict,
        canonical: {
          ...t.row.verdict.canonical,
          summary: bestSummary,
          ...(resolvedPmid ? { identifiers: { ...(t.row.verdict.canonical.identifiers ?? {}), pmid: resolvedPmid } } : {}),
        },
      };
      enrichedCount += 1;
    }
  }
  return { enrichedCount, providersUsed };
}

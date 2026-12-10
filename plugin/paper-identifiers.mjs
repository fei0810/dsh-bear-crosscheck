import { normalizeDoi } from '../src/search/corpus-query.mjs';

const DOI_HOSTS = new Set(['doi.org', 'dx.doi.org', 'www.doi.org']);

/** 标准 DOI 链接（https://doi.org/10.x/y）：主机已校验，DOI 就是路径部分。 */
export function doiFromUrl(value) {
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (DOI_HOSTS.has(url.hostname.toLowerCase())) return normalizeDoi(path);
    // Only resolve an identifier through public metadata; never fetch the supplied publisher URL.
    const embedded = path.match(/(?:^|\/)(10\.\d{4,9}\/.+)$/i)?.[1] ?? url.searchParams.get('id');
    if (embedded) return normalizeDoi(embedded);
    if (url.hostname === 'www.nature.com' && /^articles\/s[\w-]+$/.test(path)) return normalizeDoi('10.1038/' + path.slice(9));
    return null;
  } catch { /* Invalid URLs are rejected by runRead before this adapter. */ }
  return null;
}

export function arxivId(url, doi) {
  const pattern = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?$/i;
  let id = typeof doi === 'string' && /^10\.48550\/arxiv\./i.test(doi) ? doi.slice('10.48550/arxiv.'.length) : '';
  if (!id && url) {
    try {
      const u = new URL(url);
      if (!['https://arxiv.org', 'https://ar5iv.labs.arxiv.org'].includes(u.origin) || u.username || u.password) return null;
      id = u.pathname.match(/^\/(?:abs|pdf|html)\/(.+)$/)?.[1]?.replace(/\.pdf$/i, '') ?? '';
    } catch { return null; }
  }
  return pattern.test(id) ? id : null;
}

// Return the redundant selector only when the two inputs resolve to the same identity.
export function redundantSelector(doi, url) {
  if (typeof doi !== 'string' || doi.length > 512 || typeof url !== 'string' || url.length > 4096) return null;
  const id = normalizeDoi(doi);
  if (!id) return null;
  if (doiFromUrl(url) === id) return 'doi';
  const fromDoi = arxivId(null, id)?.toLowerCase();
  const fromUrl = arxivId(url, null)?.toLowerCase();
  if (!fromDoi || !fromUrl) return null;
  if (fromDoi === fromUrl || fromDoi === fromUrl.replace(/v[0-9]+$/, '')) return 'doi';
  if (fromUrl === fromDoi.replace(/v[0-9]+$/, '')) return 'url';
  return null;
}

export function pmcIdFromUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    if (!['europepmc.org', 'www.europepmc.org', 'pmc.ncbi.nlm.nih.gov', 'www.ncbi.nlm.nih.gov'].includes(u.hostname.toLowerCase()) || u.username || u.password) {
      return null;
    }
    const m = /\/articles\/(?:PMC)?([1-9]\d{0,9})(?:\/|$)/i.exec(u.pathname);
    return m ? `PMC${m[1]}` : null;
  } catch { return null; }
}

export function journalDoiForArxiv(doi, url) {
  if (typeof doi !== 'string' || doi.length > 512 || typeof url !== 'string' || url.length > 4096) return null;
  const id = normalizeDoi(doi);
  return id && !id.startsWith('10.48550/') && (arxivId(url, null) || pmcIdFromUrl(url)) ? id : null;
}

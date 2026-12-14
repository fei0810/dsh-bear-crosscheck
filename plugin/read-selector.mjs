import { redundantSelector, journalDoiForArxiv } from './paper-identifiers.mjs';
import { normalizeDoi } from '../src/search/corpus-query.mjs';

const LOCAL_SELECTORS = ['doc_id', 'path', 'query'];
const EXTERNAL_SELECTORS = ['doi', 'url'];
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export class ReadArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReadArgumentError';
    this.code = 'INVALID_ARGUMENTS';
  }
}

export function selectReadSource(args) {
  const supplied = [...LOCAL_SELECTORS, ...EXTERNAL_SELECTORS].filter(key => hasOwn(args, key) && args[key] !== undefined && args[key] !== null);
  const checkDoi = journalDoiForArxiv(args.doi, args.url);
  const redundant = checkDoi ? 'doi' : redundantSelector(args.doi, args.url);
  if (redundant) supplied.splice(supplied.indexOf(redundant), 1);
  const within = supplied.includes('query') && supplied.some(key => ['doi', 'url', 'doc_id', 'path'].includes(key));
  if (within) supplied.splice(supplied.indexOf('query'), 1);
  if (within && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 1200)) throw new ReadArgumentError('within-paper query must be 1 to 1200 characters');
  if (supplied.length !== 1) {
    throw new ReadArgumentError('provide exactly one source selector: doc_id, path, query, doi, or url');
  }
  const qualifier = args.qualifier_query;
  if (qualifier != null && (!within || typeof qualifier !== 'string' || !qualifier.trim() || qualifier.length > 1200 ||
      args.quote != null || args.offset != null)) {
    throw new ReadArgumentError('qualifier_query requires a document selector (doi, url, doc_id, or path) and a within-paper query. Use 1 to 1200 characters and omit quote and offset.');
  }
  const key = supplied[0];
  if (typeof args[key] !== 'string' || !args[key].trim()) {
    throw new ReadArgumentError(`${key} must be a non-empty string`);
  }
  const selector = args[key].trim();
  const selectorLimit = key === 'query' ? 1_200 : key === 'doi' ? 512 : 4_096;
  if (selector.length > selectorLimit) throw new ReadArgumentError(`${key} exceeds ${selectorLimit} characters`);
  if (key === 'doi' && !normalizeDoi(selector)) throw new ReadArgumentError('doi is not a valid DOI');
  if (key === 'url') {
    let parsed;
    try { parsed = new URL(selector); } catch { throw new ReadArgumentError('url must be an absolute HTTP(S) URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new ReadArgumentError('url must be an absolute HTTP(S) URL without embedded credentials');
    }
  }

  return {
    mode: LOCAL_SELECTORS.includes(key) ? 'local' : 'external',
    selector: {
      [key]: selector,
      ...(checkDoi ? { check_doi: checkDoi } : {}),
      ...(within ? { query: args.query.trim() } : {}),
      ...(qualifier != null ? { qualifier_query: qualifier.trim() } : {}),
    },
  };
}

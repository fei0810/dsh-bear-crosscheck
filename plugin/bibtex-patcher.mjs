/**
 * @fileoverview 非破坏性 BibTeX 原位修补与工作区外部 `.bib` 自动关联工具。
 *
 * 解决：
 *   1. `@inproceedings` 顶会论文核验后被强行篡改为 `@article` 及丢失 `url`/`note`/大小写花括号；
 *   2. 主 `.tex` / `.md` 使用 `\bibliography{refs}` / `\addbibresource{refs.bib}` 时与外部 `.bib` 断联。
 */
import { dirname, extname, join } from 'node:path';

const cleanText = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const PREPRINT_ENTRY_TYPES = new Set(['misc', 'unpublished', 'online', 'techreport', 'preprint', '']);
const CORE_MANAGED_FIELDS = new Set(['title', 'author', 'journal', 'booktitle', 'year', 'doi', 'eprint', 'archiveprefix']);

export function escapeBalancedBibValue(v) {
  const s = cleanText(v);
  let bal = 0;
  for (const ch of s) {
    if (ch === '{') bal++;
    else if (ch === '}') {
      bal--;
      if (bal < 0) return s.replace(/[{}]/g, '');
    }
  }
  return bal === 0 ? s : s.replace(/[{}]/g, '');
}

function allocateUniqueKey(rawKey, usedKeys) {
  const base = String(rawKey || 'ref').replace(/[^a-zA-Z0-9_.:-]/g, '') || 'ref';
  if (!usedKeys) return base;
  let uniq = base;
  let seq = 1;
  while (usedKeys.has(uniq)) uniq = `${base}_${++seq}`;
  usedKeys.add(uniq);
  return uniq;
}

function rewriteBibBlockHeaderKey(rawBlock, oldKey, newKey) {
  if (!oldKey || oldKey === newKey) return rawBlock;
  return rawBlock.replace(/^(\s*@[a-zA-Z]+\s*\{\s*)([^,\s{}]+)(\s*,)/, `$1${newKey}$3`);
}

function injectDoiIntoRawBibBlock(rawBlock, doi) {
  const trimmed = String(rawBlock ?? '').trim();
  const closeIdx = trimmed.lastIndexOf('}');
  if (closeIdx < 0) return '';
  const head = trimmed.slice(0, closeIdx).trimEnd();
  const sep = head.endsWith(',') ? '\n' : ',\n';
  return `${head}${sep}  doi = {${doi}},\n}`;
}

/**
 * 非破坏性生成或原位修补 BibTeX 条目：
 *   - 若原条目来自 `.bib`（携带 `rawBlock`）且题录本身无误（仅已核验或仅补齐缺失 DOI），保留全部原字段、条目类型与大小写保护括号；
 *   - 仅当预印本转正（`canonical.preprint_upgraded === true`）且原类型为 `@misc`/`@unpublished` 等预印本类型时才升级为 `@article`，绝不篡改 `@inproceedings`。
 */
export function formatNonDestructiveBibtex(entry, canonical = null, { usedKeys = null, titleOverlapFn = null, surnameTokensFn = null, trimDoiFn = s => cleanText(s) } = {}) {
  const src = canonical ?? entry ?? {};
  const preserveFallback = !(canonical && canonical.preprint_upgraded);
  const authors = Array.isArray(src.authors) ? src.authors.join(' and ') : cleanText(src.author || (preserveFallback ? entry?.author : '') || '');
  const firstAuthor = (typeof surnameTokensFn === 'function' ? surnameTokensFn(authors)[0] : '') || 'ref';
  const year = src.year ?? (preserveFallback ? entry?.year : null) ?? '';
  const preferredKey = (entry?.key && !/^(?:ref|tex)_\d+(?:_\d+)?$/.test(entry.key))
    ? entry.key
    : `${firstAuthor}${year || ''}`;
  const finalKey = allocateUniqueKey(preferredKey, usedKeys);
  const doi = trimDoiFn(src.published_doi || src.doi || entry?.doi || '');

  // Fast non-destructive path for authentic user-supplied BibTeX blocks without metadata errors
  if (entry?.format === 'bibtex' && entry?.rawBlock && !canonical?.preprint_upgraded) {
    const titleOk = !entry.title || !canonical?.title || (typeof titleOverlapFn === 'function' ? titleOverlapFn(entry.title, canonical.title) >= 0.35 : true);
    const yearOk = !entry.year || !canonical?.year || Math.abs(entry.year - canonical.year) <= 1;
    if (titleOk && yearOk) {
      let block = rewriteBibBlockHeaderKey(entry.rawBlock.trim(), entry.key, finalKey);
      if (!entry.doi && doi && !/\bdoi\s*=/i.test(block)) {
        block = injectDoiIntoRawBibBlock(block, doi) || block;
      }
      return block;
    }
  }

  const origType = String(entry?.entryType || '').toLowerCase();
  const type = (canonical?.preprint_upgraded && PREPRINT_ENTRY_TYPES.has(origType))
    ? 'article'
    : (origType || 'article');
  const rawTitle = (canonical && entry?.title && !/[{}]/.test(canonical.title) && (typeof titleOverlapFn === 'function' ? titleOverlapFn(entry.title, canonical.title) >= 0.9 : false))
    ? entry.title
    : (src.title || entry?.title || '');
  const title = escapeBalancedBibValue(rawTitle);
  const useBooktitle = type === 'inproceedings' || type === 'incollection' || type === 'conference';
  const venueSource = useBooktitle && preserveFallback && entry?.venue
    ? entry.venue
    : (src.venue || src.journal || (preserveFallback ? entry?.venue : '') || '');
  const venue = escapeBalancedBibValue(venueSource);

  const lines = [`@${type}{${finalKey},`];
  if (title) lines.push(`  title = {${title}},`);
  if (authors) lines.push(`  author = {${escapeBalancedBibValue(authors)}},`);
  if (venue) lines.push(`  ${useBooktitle ? 'booktitle' : 'journal'} = {${venue}},`);
  if (year) lines.push(`  year = {${year}},`);
  const extras = entry?.extraFields && typeof entry.extraFields === 'object' ? entry.extraFields : {};
  for (const [k, val] of Object.entries(extras)) {
    if (!val || CORE_MANAGED_FIELDS.has(k.toLowerCase())) continue;
    if (canonical?.preprint_upgraded && ['pages', 'volume', 'number'].includes(k.toLowerCase())) continue;
    lines.push(`  ${k} = {${escapeBalancedBibValue(val)}},`);
  }
  if (doi) lines.push(`  doi = {${doi}},`);
  if (!doi && entry?.arxiv) lines.push(`  eprint = {${entry.arxiv}},`, '  archivePrefix = {arXiv},');
  lines.push('}');
  return lines.join('\n');
}

/**
 * 从 `.tex` 或 `.md` 稿件中提取外部 `.bib` 引用指令（`\bibliography{...}`、`\addbibresource{...}`、YAML `bibliography:`）。
 */
export function extractLinkedBibSpecs(manuscriptText) {
  const src = String(manuscriptText ?? '');
  const specs = [];
  const seen = new Set();
  const push = raw => {
    const clean = String(raw ?? '').trim().replace(/^["']|["']$/g, '');
    if (!clean || clean.includes('\0') || clean.length > 240) return;
    const withExt = extname(clean).toLowerCase() === '.bib' ? clean : `${clean}.bib`;
    if (seen.has(withExt)) return;
    seen.add(withExt);
    specs.push(withExt);
  };

  // Strip LaTeX comment tails before scanning commands
  const uncommented = src.replace(/(?<!\\)%[^\r\n]*/g, '');
  for (const m of uncommented.matchAll(/\\bibliography\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) push(part);
  }
  for (const m of uncommented.matchAll(/\\addbibresource(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    push(m[1]);
  }
  // Markdown / Quarto / Pandoc YAML frontmatter bibliography: refs.bib or [a.bib, b.bib]
  const fm = /^---\r?\n([\s\S]{1,2400}?)\r?\n---/.exec(src);
  if (fm) {
    const inline = /^\s*bibliography\s*:\s*([^\r\n#]+)/m.exec(fm[1]);
    if (inline) {
      const val = inline[1].trim();
      if (val.startsWith('[') && val.endsWith(']')) {
        for (const p of val.slice(1, -1).split(',')) push(p);
      } else {
        push(val);
      }
    }
  }
  return specs.slice(0, 8);
}

/**
 * 在授权 `workspaceRoots` 内安全读取主稿件关联的外部 `.bib` 文件。
 */
export async function loadLinkedWorkspaceBibs({
  manuscriptText,
  sourceRelativePath = '',
  explicitBibPath = '',
  workspaceRoots = [],
  readDraftFile,
} = {}) {
  if (typeof readDraftFile !== 'function' || !Array.isArray(workspaceRoots) || !workspaceRoots.length) {
    return { ok: true, bibFiles: [], combinedBibText: '', missingBibs: [] };
  }
  const baseDir = sourceRelativePath && sourceRelativePath.includes('/')
    ? dirname(sourceRelativePath)
    : '';
  const rawSpecs = [];
  if (explicitBibPath && String(explicitBibPath).trim()) {
    const p = String(explicitBibPath).trim();
    rawSpecs.push(extname(p).toLowerCase() === '.bib' ? p : `${p}.bib`);
  } else {
    for (const spec of extractLinkedBibSpecs(manuscriptText)) {
      rawSpecs.push(baseDir && !spec.startsWith('/') && !spec.startsWith('~') ? join(baseDir, spec) : spec);
    }
  }
  if (!rawSpecs.length) return { ok: true, bibFiles: [], combinedBibText: '', missingBibs: [] };

  const bibFiles = [];
  const bibChunks = [];
  const missingBibs = [];
  const seenReal = new Set();
  for (const spec of rawSpecs) {
    const res = await readDraftFile(spec, { workspaceRoots });
    if (!res.ok) {
      if (explicitBibPath) return { ok: false, error: res.error };
      missingBibs.push(spec);
      continue;
    }
    if (seenReal.has(res.realPath)) continue;
    seenReal.add(res.realPath);
    bibFiles.push(res.relativePath);
    bibChunks.push(res.content);
  }
  return {
    ok: true,
    bibFiles,
    combinedBibText: bibChunks.join('\n\n'),
    missingBibs,
  };
}

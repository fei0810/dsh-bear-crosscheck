/**
 * @fileoverview 确定性 Markdown 审计报告渲染与批量审计载荷裁剪工具。
 *
 * 供 MCP 客户端（Claude Code / Codex / Cursor）、受控落盘报告与批量验引共用，
 * 防止宿主模型口头转述时遗漏修正项、撤稿/张冠李戴告警或反方线索。
 */

const escMdLabel = s => String(s ?? '').replace(/[\[\]\r\n\\`*_<>]/g, ' ').replace(/\s+/g, ' ').trim();
const safeHttpsUrl = raw => {
  try {
    const u = new URL(String(raw ?? ''));
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
};

const AUDIT_STATUS_LABELS = Object.freeze({
  verified: '已核验',
  retracted: '已撤稿告警',
  fabricated_doi: '疑似编造 DOI',
  claim_mismatch: '疑似张冠李戴',
  author_year_mismatch: '作者或年份不符',
  title_mismatch: '题名不符',
  preprint_superseded: '已有正式期刊版',
  unverified: '待核实',
});

const VERDICT_LABELS = Object.freeze({
  keep: '可保留',
  revise: '建议改写',
  omit: '建议移除此处引用',
  unverified: '待核实',
});

const CLUE_LABELS = Object.freeze({
  seminal: '基石文献',
  counter: '反方线索',
  replication: '独立复验',
});

export function joinBibEntriesWithinLimit(bibList, maxChars = 1800) {
  const kept = [];
  let len = 0;
  for (const bib of bibList) {
    const add = (kept.length ? 2 : 0) + bib.length;
    if (len + add > maxChars) break;
    kept.push(bib);
    len += add;
  }
  return kept.join('\n\n');
}

const HIGH_PRIORITY_STATUSES = new Set(['retracted', 'fabricated_doi', 'claim_mismatch', 'author_year_mismatch', 'title_mismatch', 'preprint_superseded']);
const STATUS_EVICT_GROUPS = [
  new Set(['verified']),
  new Set(['unverified']),
  new Set(['preprint_superseded', 'author_year_mismatch', 'title_mismatch']),
  new Set(['claim_mismatch']),
];

function dropLowestPriorityAuditItem(items) {
  for (const group of STATUS_EVICT_GROUPS) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (group.has(items[i]?.status)) { items.splice(i, 1); return true; }
    }
  }
  if (items.length > 0) { items.pop(); return true; }
  return false;
}

export function finalizeBatchAuditSize(audit, { formatBibtexEntry, maxBytes = 7400 } = {}) {
  const fits = () => Buffer.byteLength(JSON.stringify(audit)) <= maxBytes;
  if (fits()) return audit;
  if (audit.completed_references) { delete audit.completed_references; if (fits()) return audit; }
  for (const item of audit.items) delete item.raw;
  if (fits()) return audit;
  for (const item of audit.items) delete item.corrected_bibtex;
  if (fits()) return audit;
  for (const item of audit.items) {
    if (item.claimed) delete item.claimed;
    if (item.canonical?.authors) item.canonical.authors = item.canonical.authors.slice(0, 1);
    if (item.reason?.length > 90) item.reason = `${item.reason.slice(0, 87)}…`;
  }
  if (fits()) return audit;
  if (typeof formatBibtexEntry === 'function') {
    const issueBibs = audit.items
      .filter(i => HIGH_PRIORITY_STATUSES.has(i.status) && i.status !== 'retracted' && i.canonical?.doi)
      .map(i => formatBibtexEntry({ key: i.key, entryType: 'article' }, i.canonical));
    audit.corrected_bibtex = joinBibEntriesWithinLimit(issueBibs, 1800);
    if (fits()) return audit;
  }
  for (const item of audit.items) {
    if (item.status === 'verified') {
      item.reason = '已核验';
      if (item.canonical) {
        item.canonical = {
          ...(item.canonical.doi ? { doi: item.canonical.doi } : {}),
          ...(item.canonical.url ? { url: item.canonical.url } : {}),
        };
      }
    } else {
      if (item.canonical?.venue) item.canonical.venue = item.canonical.venue.slice(0, 40);
      if (item.canonical?.title) item.canonical.title = item.canonical.title.slice(0, 80);
    }
  }
  if (fits()) return audit;
  audit.corrected_bibtex = '';
  if (fits()) return audit;
  for (const item of audit.items) {
    if (item.reason?.length > 36) item.reason = `${item.reason.slice(0, 33)}…`;
    if (item.canonical) {
      item.canonical = {
        ...(item.canonical.doi ? { doi: item.canonical.doi } : {}),
        ...(item.canonical.url ? { url: item.canonical.url } : {}),
      };
    }
  }
  if (fits()) return audit;
  let omitted = 0;
  while (audit.items.length > 0 && !fits()) {
    dropLowestPriorityAuditItem(audit.items);
    omitted++;
    audit.summary.omitted_for_size = omitted;
  }
  if (omitted > 0 && !fits()) {
    audit.corrected_bibtex = '';
    if (!fits()) delete audit.summary.omitted_for_size;
  }
  return audit;
}

export function renderBatchAuditMarkdown(audit = {}) {
  const s = audit.summary ?? {};
  const cov = s.claim_check_coverage;
  const unchk = s.unchecked;
  const lines = [
    '# Bear CrossCheck · 参考文献批量核验报告',
    '',
    ...(audit.source_file ? [`- **来源文件**：\`${audit.source_file}\``] : []),
    ...(Array.isArray(audit.expanded_tex_files) && audit.expanded_tex_files.length ? [`- **自动展开子章节（${audit.expanded_tex_files.length} 个）**：${audit.expanded_tex_files.map(f => `\`${f}\``).join('、')}`] : []),
    ...(Array.isArray(audit.linked_bib_files) && audit.linked_bib_files.length ? [`- **自动关联书目库**：${audit.linked_bib_files.map(f => `\`${f}\``).join('、')}`] : []),
    `- **识别格式**：\`${audit.source_format || 'auto'}\``,
    `- **核验统计**：共 ${s.total ?? audit.items?.length ?? 0} 条（总检出 ${s.detected_total ?? s.total ?? 0} 条）· 已核验 ${s.verified ?? 0}${s.doi_completed ? `（自动补齐 DOI ${s.doi_completed}）` : ''} · 发现问题 ${s.issues ?? 0} · 待核实 ${s.unverified ?? 0}`,
    `- **问题分布**：已撤稿 ${s.retracted ?? 0} · 疑似编造 DOI ${s.fabricated_doi ?? 0} · 疑似张冠李戴 ${s.claim_mismatch ?? 0} · 作者/年份/题名不符 ${s.mismatch ?? 0} · 预印本已正式发表 ${s.preprint_superseded ?? 0}`,
    ...(unchk ? [`- **待核实原因拆分**：未关联定义键 ${unchk.unresolved_key ?? 0} · 缺标识符保护跳过 ${unchk.no_identifier ?? 0} · 检索服务异常 ${unchk.transport_error ?? 0} · 公开库未命中 ${unchk.not_found ?? 0}`] : []),
    ...(cov ? [`- **正文引述核查覆盖度**：识别含引文句 ${cov.cited_sentences_total} 句（单引句核查 ${cov.sole_citation_sentences_checked} 句 · 多引/歧义句跳过 ${cov.skipped_multi_citation_sentences} 句）；已对照摘要核查 ${cov.entries_checked_against_abstract} 篇 · 缺摘要未核查 ${cov.entries_skipped_no_abstract} 篇`] : []),
    ...(s.abstracts_enriched ? [`- **摘要补齐**：已为 ${s.abstracts_enriched} 条无摘要高权威引用补拉 PubMed/Europe PMC 摘要完成张冠李戴联审`] : []),
    ...(s.unprocessed > 0 ? [`- **超时未处理**：本批有 ${s.unprocessed} 条因超时未完成（下次传 \`offset: ${s.next_offset}\` 将自动从中断处重审，不漏条目）`] : []),
    ...(s.truncated_entries > 0 && !(s.unprocessed > 0) ? [`- **待续审**：剩余 ${s.truncated_entries} 条未核对（下次传 \`offset: ${s.next_offset}\` 续审）`] : []),
    '',
    '## 逐条核验明细',
    '',
    '| # | 引用键 | 状态 | 说明与核验链接 |',
    '| --- | --- | --- | --- |',
  ];
  for (const [idx, item] of (audit.items ?? []).entries()) {
    const label = AUDIT_STATUS_LABELS[item.status] || item.status;
    const badge = item.doi_completed ? `${label} · 已补齐 DOI` : label;
    const url = safeHttpsUrl(item.canonical?.url);
    const link = url ? ` [官方记录](<${url}>)` : '';
    const detail = `${escMdLabel(item.reason || '')}${link}`.replace(/\|/g, '\\|');
    lines.push(`| ${idx + 1} | \`${escMdLabel(item.key)}\` | ${badge} | ${detail} |`);
  }
  const issuesOnly = (audit.items ?? []).filter(i => i.status !== 'verified');
  if (issuesOnly.length) {
    lines.push('', '## 需优先处理的问题条目', '');
    for (const item of issuesOnly) {
      const url = safeHttpsUrl(item.canonical?.url);
      lines.push(`- **${escMdLabel(item.key)}**（${AUDIT_STATUS_LABELS[item.status] || item.status}）：${escMdLabel(item.reason || '')}${url ? ` — [查看原文](<${url}>)` : ''}`);
    }
  }
  if (audit.completed_references) {
    lines.push('', '## 补齐 DOI 后的规范参考文献列表', '', '```text', audit.completed_references.replace(/```/g, '\\`\\`\\`'), '```');
  }
  if (audit.corrected_bibtex) {
    lines.push('', '## 修正后的 BibTeX', '', '```bibtex', audit.corrected_bibtex.replace(/```/g, '\\`\\`\\`'), '```');
  }
  return `${lines.join('\n')}\n`;
}

function formatSentenceChunkBody(review) {
  let annotated = '';
  let verifiedOnly = [];
  let cursor = 0;
  const draft = String(review.draft ?? '');
  const details = [];
  for (const [i, item] of (review.items ?? []).entries()) {
    const gap = draft.slice(cursor, item.at);
    annotated += gap;
    const sentText = item.decision !== 'unverified' && item.revision ? item.revision : item.original;
    const shortReason = String(item.reason || '请核对原论文').replace(/\s+/g, ' ').slice(0, 56);
    annotated += item.decision === 'unverified'
      ? `${sentText}【待核实：${shortReason}】`
      : sentText;
    if (item.decision !== 'unverified' && sentText) verifiedOnly.push(sentText);
    cursor = item.at + item.original.length;
    const evLinks = (item.evidence ?? []).map((ref, j) => {
      const url = safeHttpsUrl(ref.url);
      const tag = `出处 ${j + 1}${ref.page ? ` · 第 ${ref.page} 页` : ''}${ref.scope === 'abstract_only' ? ' · 仅摘要' : ''}`;
      return url ? `[${tag}](<${url}>)` : tag;
    }).join('；');
    const locTag = Number.isInteger(item.line_start)
      ? `（L${item.line_start}${item.line_end && item.line_end !== item.line_start ? `–L${item.line_end}` : ''}）`
      : '';
    details.push(`### 第 ${i + 1} 句${locTag} · ${VERDICT_LABELS[item.decision] || item.decision}`);
    details.push(`- **原句**：${item.original}`);
    if (item.decision === 'revise' && item.revision) details.push(`- **建议改写**：${item.revision}`);
    if (item.reason) details.push(`- **说明**：${item.reason}`);
    if (evLinks) details.push(`- **依据**：${evLinks}`);
    for (const ref of item.evidence ?? []) {
      if (ref.quote) details.push(`> ${String(ref.quote).replace(/\r?\n/g, ' ')}`);
    }
    details.push('');
  }
  annotated += draft.slice(cursor);
  return { annotated: annotated.trim(), verifiedOnly, details };
}

export function renderSentenceReviewMarkdown(review = {}) {
  const { annotated, verifiedOnly, details } = formatSentenceChunkBody(review);
  const chunkNote = Number.isInteger(review.chunk_index) && Number.isInteger(review.chunk_total)
    ? `（第 ${review.chunk_index}/${review.chunk_total} 段）`
    : '';
  const lines = [
    `# Bear CrossCheck · 稿句核对报告${chunkNote}`,
    '',
    ...(review.source_file ? [`- **来源文件**：\`${review.source_file}\`${review.source_sha256 ? `（SHA-256: \`${String(review.source_sha256).slice(0, 16)}…\`）` : ''}`] : []),
    ...(review.section_id ? [`- **所属长节**：\`${review.section_id}\``] : []),
    `- **核实进度**：已核实 ${verifiedOnly.length} / ${(review.items ?? []).length} 句`,
    '',
    '## 修订稿（含待核实标记）',
    '',
    annotated,
    '',
    '## 逐句明细',
    '',
    ...details,
  ];
  if (Array.isArray(review.related_clues) && review.related_clues.length) {
    lines.push('## 可能遗漏的关键文献 / 反方线索', '');
    for (const clue of review.related_clues) {
      const url = safeHttpsUrl(clue.url);
      const title = escMdLabel(clue.title);
      lines.push(`- [${CLUE_LABELS[clue.kind] || '相关线索'}] ${url ? `[${title}](<${url}>)` : title}${clue.year ? `（${clue.year}）` : ''}${clue.note ? `：${escMdLabel(clue.note)}` : ''}`);
    }
    if (review.deep_review_handoff) {
      lines.push('', `> 提示：已检出反方线索，如需深入审计可配合 \`${review.deep_review_handoff}\`。`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderSectionReviewMarkdown(chunks = [], { sectionId = '' } = {}) {
  const sorted = [...chunks].sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0));
  if (sorted.length === 1) return renderSentenceReviewMarkdown(sorted[0]);
  const annotatedParts = [];
  const verifiedSentences = [];
  const clueSeen = new Set();
  const mergedClues = [];
  const chunkBlocks = [];
  let totalItems = 0;
  for (const [idx, ch] of sorted.entries()) {
    const body = formatSentenceChunkBody(ch);
    annotatedParts.push(body.annotated);
    verifiedSentences.push(...body.verifiedOnly);
    totalItems += (ch.items ?? []).length;
    chunkBlocks.push(`## 第 ${ch.chunk_index ?? idx + 1} 段`, '', ...body.details);
    for (const clue of ch.related_clues ?? []) {
      const k = clue.doi || clue.url || clue.title;
      if (k && !clueSeen.has(k)) { clueSeen.add(k); mergedClues.push(clue); }
    }
  }
  const lines = [
    `# Bear CrossCheck · 长段落整节核对汇总${sectionId ? `（${escMdLabel(sectionId)}）` : ''}`,
    '',
    `- **汇总段落**：${sorted.length} 段 · 共 ${totalItems} 句 · 已核实 ${verifiedSentences.length} 句 · 待核实 ${totalItems - verifiedSentences.length} 句`,
    '',
    '## 整节修订稿（含待核实标记）',
    '',
    annotatedParts.join('\n\n'),
    '',
    ...chunkBlocks,
  ];
  if (mergedClues.length) {
    lines.push('## 汇总关键文献 / 反方线索', '');
    for (const clue of mergedClues) {
      const url = safeHttpsUrl(clue.url);
      const title = escMdLabel(clue.title);
      lines.push(`- [${CLUE_LABELS[clue.kind] || '相关线索'}] ${url ? `[${title}](<${url}>)` : title}${clue.year ? `（${clue.year}）` : ''}${clue.note ? `：${escMdLabel(clue.note)}` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function renderReviewMarkdownReport(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.format === 'crosscheck.batch_audit.v1') return renderBatchAuditMarkdown(result);
  if (result.format === 'crosscheck.review.v1') return renderSentenceReviewMarkdown(result);
  if (result.format === 'crosscheck.section_plan.v1') {
    const lines = [
      `# Bear CrossCheck · 长稿件分段核对计划（\`${result.source_file || result.section_id || 'draft'}\`）`,
      '',
      `共识别为 **${result.total_chunks}** 个受控核对段（每段 <= 8 句、<= 4200 字符），请按 \`chunk_index\` 逐段调用 \`bear_review\` 并保持同一 \`section_id\`：`,
      '',
    ];
    for (const c of result.chunks ?? []) {
      const body = String(c.preview ?? c.text ?? '');
      const len = Number.isInteger(c.chars) ? c.chars : body.length;
      lines.push(`- **第 ${c.chunk_index}/${c.chunk_total} 段**（${c.sentence_count} 句，${len} 字）：${escMdLabel(body.slice(0, 96))}${body.length > 96 ? '…' : ''}`);
    }
    return `${lines.join('\n')}\n`;
  }
  if (result.format === 'crosscheck.section_chunk.v1') {
    return `# Bear CrossCheck · 长稿分段原文（第 ${result.chunk_index}/${result.chunk_total} 段）\n\n- **来源文件**：\`${result.source_file || 'draft'}\`\n- **字符范围**：\`${result.char_start}..${result.char_end}\`（${result.sentence_count} 句）\n\n\`\`\`text\n${String(result.draft || '').replace(/```/g, '\\`\\`\\`')}\n\`\`\`\n`;
  }
  return '';
}

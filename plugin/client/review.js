// Browser extension loaded by the DSH client module loader.
window.__ModuleLoader__.load({
  id: 'dsh-bear-crosscheck',
  factory: require => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect } = React;
    const id = 'dsh-bear-crosscheck';
    const kind = 'bear-evidence';
    const CRED_REFS = [
      'BEAR_BOHRIUM_ACCESS_KEY',
      'BEAR_EXA_API_KEYS',
      'BEAR_PARALLEL_API_KEYS',
      'BEAR_FIRECRAWL_API_KEY',
      'BEAR_S2_API_KEYS',
      'BEAR_NCBI_API_KEY',
      'BEAR_OPENALEX_API_KEYS',
    ];
    const SUPP_TITLE_RE = /^(?:supplemental|supplementary)\s+(?:information|material|materials|data|file|files|figure|table|appendix)\b|^figure\s+\d+\s*[—–-]\s*figure\s+supplement\b|^(?:additional\s+file|multimedia\s+component)\s+\d+\b/i;
    const verdict = { keep: '可保留', revise: '建议改写', omit: '建议移除此处引用', unverified: '待核实' };
    const css = `.bear-review{box-sizing:border-box;background:var(--dsw-alias-card-fill);color:var(--dsw-alias-label-primary,#22352f);border:1px solid var(--dsw-alias-border-l2,#cbd8d2);border-radius:var(--dsw-radius-lg,10px);padding:16px;font:14px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}.bear-review *{box-sizing:border-box}.bear-review h3{font-size:16px;margin:0}.bear-review p,.bear-review blockquote{margin:8px 0}
      .bear-review .actions,.bear-stack>.actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:10px 0 0}.bear-review button,.bear-review a,.bear-stack>.actions button{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,#205544);background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l3,#b5cbc2);border-radius:var(--dsw-radius-sm,6px);padding:4px 10px;cursor:pointer;text-decoration:none;transition:background 100ms ease,border-color 100ms ease}
      .bear-review button:hover,.bear-review a:hover,.bear-stack>.actions button:hover{background:var(--dsw-alias-interactive-bg-hover-solid,#e4f0e9)}.bear-review button[aria-pressed=true]{background:var(--dsw-alias-state-business-tertiary,#e4f0e9);border-color:var(--dsw-alias-state-business-primary,#205544);color:var(--dsw-alias-label-primary,#205544)}.bear-review button:disabled,.bear-stack>.actions button:disabled{opacity:.5;cursor:default}
      .bear-review .sentence{border-top:1px solid var(--dsw-alias-border-l2,#dce4df);padding:12px 0 4px;margin-top:12px}.bear-review small,.bear-papers p{color:var(--dsw-alias-label-secondary,#53665e)}.bear-review .manuscript{white-space:pre-wrap}.bear-review mark{color:inherit;background:rgba(245,178,39,.26);border-radius:3px;padding:1px 3px}body[data-ds-dark-theme] .bear-review mark{background:rgba(247,173,49,.24);color:var(--dsw-alias-label-primary,#f5f7fa)}
      .bear-review blockquote{border-inline-start:3px solid var(--dsw-alias-state-business-primary,#75a18e);padding:4px 12px;white-space:pre-wrap;font:15px/1.65 Georgia,serif;color:var(--dsw-alias-label-primary,inherit)}.bear-review textarea,.bear-review input{font:inherit;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary,#22352f);border:1px solid var(--dsw-alias-border-l4,#98afa3);border-radius:var(--dsw-radius-sm,6px);padding:6px 8px;width:100%}
      .bear-papers{padding:10px 14px;margin:8px 0}.bear-papers summary{cursor:pointer;font-weight:600}.bear-papers summary small{font-weight:400}.bear-papers ol{padding-left:22px;margin:0}.bear-papers li{padding:7px 0}.bear-papers li a,.bear-papers li a:hover{font:inherit;color:var(--dsw-alias-link,#185744);background:transparent;text-decoration:underline;text-underline-offset:3px;border:0;padding:0}.bear-papers li small{display:block}.bear-papers p{font-size:13px}
      .bear-review textarea{min-height:72px}.bear-review .pending{color:var(--dsw-alias-state-warn-label,#835611)}body[data-ds-dark-theme] .bear-review .pending{color:var(--dsw-alias-state-warn-secondary,#f7ad31)}.bear-clues{border-top:1px dashed var(--dsw-alias-border-l2,#dce4df);margin-top:12px;padding-top:10px}.bear-clues ul{margin:6px 0 0;padding-left:18px}.bear-clues li{margin:4px 0}
      .bear-badge{display:inline-block;font-size:11px;line-height:1.45;font-weight:600;padding:1px 7px;border-radius:4px;margin-right:6px;vertical-align:middle;border:1px solid var(--dsw-alias-border-l3,#b5cbc2);color:var(--dsw-alias-label-secondary,#475a53);background:rgba(127,127,127,.06)}
      .bear-badge[data-tone=ok]{color:var(--dsw-alias-state-business-primary,#185744);background:rgba(32,85,68,.08);border-color:rgba(32,85,68,.30)}.bear-badge[data-tone=warn]{color:var(--dsw-alias-state-warn-label,#8a4b08);background:rgba(245,178,39,.16);border-color:rgba(217,119,6,.38)}.bear-badge[data-tone=info]{color:#1d4ed8;background:rgba(37,99,235,.08);border-color:rgba(37,99,235,.28)}.bear-badge[data-tone=danger]{color:var(--dsw-alias-state-error-primary,#b42318);background:rgba(217,45,32,.10);border-color:rgba(217,45,32,.40)}
      body[data-ds-dark-theme] .bear-badge{color:var(--dsw-alias-label-secondary,#c7d2ce);background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.20)}body[data-ds-dark-theme] .bear-badge[data-tone=ok]{color:#6ee7b7;background:rgba(16,185,129,.16);border-color:rgba(52,211,153,.38)}body[data-ds-dark-theme] .bear-badge[data-tone=warn]{color:#fcd34d;background:rgba(245,158,11,.18);border-color:rgba(251,191,36,.42)}body[data-ds-dark-theme] .bear-badge[data-tone=info]{color:#93c5fd;background:rgba(59,130,246,.18);border-color:rgba(96,165,250,.42)}body[data-ds-dark-theme] .bear-badge[data-tone=danger]{color:#fda29b;background:rgba(240,68,56,.20);border-color:rgba(249,112,102,.48)}
      .bear-review .sentence[data-risk=high]{border-inline-start:3px solid var(--dsw-alias-state-error-primary,#d92d20);padding-inline:10px 8px;background:rgba(217,45,32,.035);border-radius:0 6px 6px 0}body[data-ds-dark-theme] .bear-review .sentence[data-risk=high]{border-inline-start-color:#f97066;background:rgba(240,68,56,.08)}
      .bear-review .sentence[data-risk=warn]{border-inline-start:3px solid var(--dsw-alias-state-warn-label,#d97706);padding-inline:10px 8px;background:rgba(245,178,39,.05);border-radius:0 6px 6px 0}body[data-ds-dark-theme] .bear-review .sentence[data-risk=warn]{border-inline-start-color:#fbbf24;background:rgba(245,158,11,.08)}
      .bear-summary-alert{color:var(--dsw-alias-state-error-primary,#b42318);font-weight:600}body[data-ds-dark-theme] .bear-summary-alert{color:#fda29b}.bear-stack{display:flex;flex-direction:column;gap:10px}.bear-review :focus-visible,.bear-cfg :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#17694d);outline-offset:2px}
      .bear-cfg{box-sizing:border-box;background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.10));color:var(--dsw-alias-label-primary,inherit);border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));border-radius:10px;padding:16px;font:13px/1.6 system-ui,sans-serif;margin:8px 0}.bear-cfg *{box-sizing:border-box}.bear-cfg h4{margin:0 0 8px;font-size:14px;font-weight:600}
      .bear-cfg .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin:10px 0}.bear-cfg label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}.bear-cfg input:not([type=checkbox]),.bear-cfg select,.bear-cfg textarea{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.12));border:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.35));border-radius:6px;padding:6px 9px;width:100%}
      .bear-cfg label.chk{flex-direction:row;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-primary,inherit);cursor:pointer}.bear-cfg input[type=checkbox]{width:15px;height:15px;accent-color:var(--dsw-alias-state-business-primary,#1f7a5c)}.bear-cfg option{background:var(--dsw-alias-bg-base,#1e1f22);color:var(--dsw-alias-label-primary,inherit)}.bear-cfg .row{display:flex;gap:8px;align-items:center}.bear-cfg .row input{flex:1}
      .bear-cfg .actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px}.bear-cfg button{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.15));border:1px solid var(--dsw-alias-border-l4,rgba(127,127,127,.35));border-radius:6px;padding:5px 12px;cursor:pointer}.bear-cfg button.primary{background:var(--dsw-alias-state-business-primary,#1f7a5c);color:#fff;border-color:transparent}.bear-cfg button:disabled{opacity:.5;cursor:default}
      .bear-cfg details{margin-top:12px;border-top:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));padding-top:10px}.bear-cfg summary{cursor:pointer;font-weight:500}.bear-cfg small{display:block;color:var(--dsw-alias-label-tertiary,#888);margin-top:3px}`;
    const btn = (label, onClick, extra) => h('button', { type: 'button', onClick, ...extra }, label);
    function highlight(text, focus) {
      const start = focus ? text.indexOf(focus) : -1;
      return start < 0 ? text : h(React.Fragment, null, text.slice(0, start), h('mark', null, focus), text.slice(start + focus.length));
    }
    function changed(original, revision) {
      let left = 0, right = 0;
      while (left < original.length && left < revision.length && original[left] === revision[left]) left++;
      while (right < original.length - left && right < revision.length - left &&
        original[original.length - right - 1] === revision[revision.length - right - 1]) right++;
      return h(React.Fragment, null, revision.slice(0, left), h('mark', null, revision.slice(left, revision.length - right)), revision.slice(revision.length - right));
    }
    function formatSectionLabel(raw) {
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (!s) return '';
      let m = /^(?:s|sec)[_-]?(\d+[a-z0-9._-]*)$/i.exec(s);
      if (m) return '第 ' + m[1] + ' 节';
      m = /^(?:fig|figure)[_-]?(\d+[a-z0-9._-]*)$/i.exec(s);
      if (m) return '图 ' + m[1];
      m = /^(?:tbl|table)[_-]?(\d+[a-z0-9._-]*)$/i.exec(s);
      if (m) return '表 ' + m[1];
      return s;
    }
    function place(ref) {
      if (typeof ref?.url === 'string' && ref.url.startsWith('bear-local://')) {
        return ['本地文献库', ref.page && '第 ' + ref.page + ' 页', formatSectionLabel(ref.section)].filter(Boolean).join(' · ');
      }
      try {
        const paper = new URL(ref.url);
        const rawLoc = ref.section || (!ref.page && paper.hash.slice(1));
        const location = [ref.page && '第 ' + ref.page + ' 页', formatSectionLabel(rawLoc)].filter(Boolean).join(' · ');
        return [ref.scope === 'abstract_only' && '仅摘要', paper.hostname, location].filter(Boolean).join(' · ');
      } catch {
        return [ref.scope === 'abstract_only' && '仅摘要', ref.page && '第 ' + ref.page + ' 页', formatSectionLabel(ref.section)].filter(Boolean).join(' · ');
      }
    }
    const escMdLabel = s => String(s || '').replace(/[\[\]\r\n\\`*_<>]/g, ' ').trim();
    const citation = ref => {
      const label = escMdLabel(place(ref));
      const safeUrl = safeHttpsUrl(ref?.url);
      return safeUrl ? '[' + label + '](<' + safeUrl + '>)' : label;
    };
    function Evidence({ review, row, index, select }) {
      const item = review.items[row], ref = item?.evidence[index];
      if (!ref) return h('p', null, '暂未定位到对应的原文段落。');
      const safeUrl = safeHttpsUrl(ref.url);
      return h('section', { className: 'bear-review', 'aria-label': '原文对照' }, h('style', null, css),
        h('h3', null, '原文对照'), h('small', null, '稿件第 ' + (row + 1) + ' 句'),
        h('p', null, highlight(item.original, ref.focus)),
        item.revision && item.revision !== item.original && h('p', null, highlight(item.revision, ref.focus)),
        h('div', { className: 'actions', 'aria-label': '选择出处' }, item.evidence.map((r, i) =>
          btn('出处 ' + (i + 1), () => select(i), { key: r.id + i, 'aria-pressed': i === index }))),
        h('p', null, h('strong', null, ref.title || '论文原文')), h('small', null, place(ref)),
        ref.layout === 'region' ? h('p', { className: 'pending' }, '此处包含公式或跨栏排版，建议打开原页核对。') :
          !ref.layout && ref.page && /#page=/.test(ref.url) && safeUrl ? h('p', null, '历史会话摘录，请打开原文页面核对。') :
          h('blockquote', null, ref.before, h('mark', null, ref.quote), ref.after),
        safeUrl
          ? h('a', { href: safeUrl, target: '_blank', rel: 'noopener noreferrer' }, ref.layout === 'region' ? '打开原页区域' : '查看论文原文')
          : h('small', null, '本地 PDF 文献' + (ref.page ? ' · 第 ' + ref.page + ' 页' : '') + '（请在本地文献库核对原页）'));
    }
    function Pane({ useTabInfo }) {
      const { tab } = useTabInfo();
      const params = tab.navigation.params;
      const [choice, setChoice] = useState(null);
      if (!params?.review) return null;
      const selected = choice?.navigation === tab.navigation.revision ? choice.index : params.index;
      return h(Evidence, { ...params, index: selected, select: index => setChoice({ navigation: tab.navigation.revision, index }) });
    }
    const isItemAccepted = (item, state) => item.decision !== 'unverified' && state?.edit == null
      && (typeof state?.accepted === 'boolean' ? state.accepted : (item.decision === 'keep' && Boolean(item.revision)));
    function reviewMarkdown(review, states) {
      let text = '', annotated = '', cursor = 0;
      const verifiedSentences = [];
      const notes = [];
      for (const [i, item] of review.items.entries()) {
        const state = states[i] || {};
        const acc = isItemAccepted(item, state);
        const gap = review.draft.slice(cursor, item.at);
        text += gap;
        annotated += gap;
        const sentence = acc ? item.revision : state.edit ?? item.original;
        text += sentence;
        const shortReason = String(item.reason || '请核对原论文').replace(/\s+/g, ' ').slice(0, 56);
        annotated += item.decision === 'unverified'
          ? sentence + '【待核实：' + shortReason + '】'
          : (state.edit != null && state.edit !== item.revision ? sentence + '【已编辑待复核】' : sentence);
        if (acc && sentence) verifiedSentences.push(sentence);
        cursor = item.at + item.original.length;
        const status = acc ? (item.decision === 'keep' ? '已核实保留' : '已采纳改写') : state.edit != null ? '已编辑，待复核' : (item.decision === 'unverified' ? '待核实' : '未采纳');
        notes.push('### 第 ' + (i + 1) + ' 句 · ' + status, '原句：' + item.original,
          verdict[item.decision] + (item.reason ? '。' + item.reason : ''), '当前稿句：' + sentence,
          ...item.evidence.map(ref => (ref.layout === 'region' ? '需对照原页核实。' : '> ' + ref.quote) + '\n\n' + citation(ref)), '');
      }
      if (Array.isArray(review.related_clues) && review.related_clues.length) {
        const clueTag = { seminal: '基石文献', counter: '反方线索', replication: '独立复验' };
        notes.push('### 可能遗漏的关键文献 / 反方线索',
          ...review.related_clues.map(c => {
            const safeUrl = safeHttpsUrl(c.url);
            const titleText = escMdLabel(c.title);
            const link = safeUrl ? `[${titleText || safeUrl}](<${safeUrl}>)` : titleText;
            return `- [${clueTag[c.kind] || '相关线索'}] ${link}${c.year ? '（' + c.year + '）' : ''}${c.note ? '：' + escMdLabel(c.note) : ''}`;
          }), '');
        if (review.deep_review_handoff) {
          notes.push('提示：如需更深入的反方证据核查报告，可进一步配合 ' + review.deep_review_handoff + ' 核查。', '');
        }
      }
      const tail = review.draft.slice(cursor);
      const paragraph = (text + tail).trim();
      const annotatedParagraph = (annotated + tail).trim();
      const verifiedOnlyParagraph = verifiedSentences.join(' ').trim();
      return { paragraph, annotatedParagraph, verifiedOnlyParagraph, record: '# 有据可查 · 核对记录\n\n' + annotatedParagraph + '\n\n' + notes.join('\n\n') };
    }
    const auditStatusLabel = {
      verified: '已核验',
      retracted: '已撤稿告警',
      fabricated_doi: '疑似编造 DOI',
      claim_mismatch: '疑似张冠李戴',
      author_year_mismatch: '作者或年份不符',
      title_mismatch: '题名不符',
      preprint_superseded: '已有正式期刊版',
      unverified: '待核实',
    };
    const auditStatusTone = {
      verified: 'ok',
      retracted: 'danger',
      fabricated_doi: 'danger',
      claim_mismatch: 'warn',
      author_year_mismatch: 'warn',
      title_mismatch: 'warn',
      preprint_superseded: 'info',
      unverified: 'warn',
    };
    const safeHttpsUrl = raw => {
      try {
        const u = new URL(String(raw || ''));
        return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
      } catch { return ''; }
    };
    function batchAuditMarkdown(audit) {
      const s = audit.summary || {};
      const warnParts = [
        audit.status === 'partial' && '部分条目因总超时未完成',
        s.truncated_entries > 0 && `输入共 ${s.detected_total ?? (s.total + s.truncated_entries)} 条，本次仅核对前 ${s.total ?? 0} 条（${s.truncated_entries} 条超出上限未审）`,
        s.unprocessed > 0 && `${s.unprocessed} 条未处理`,
        s.omitted_for_size > 0 && `${s.omitted_for_size} 条因体积上限未展开明细`,
      ].filter(Boolean);
      const lines = [
        '# 有据可查 · 参考文献批量核对记录',
        `总计 ${s.total ?? audit.items?.length ?? 0} 条：已核验 ${s.verified ?? 0}${s.doi_completed ? `（自动补齐 DOI ${s.doi_completed}）` : ''}，发现问题 ${s.issues ?? 0}（编造 DOI ${s.fabricated_doi ?? 0}，作者/年份/题名不符 ${s.mismatch ?? 0}${s.claim_mismatch ? `，疑似张冠李戴 ${s.claim_mismatch}` : ''}，预印本已正式发表 ${s.preprint_superseded ?? 0}${s.retracted ? `，已撤稿 ${s.retracted}` : ''}，待核实 ${s.unverified ?? 0}）。`,
        ...(warnParts.length ? [`注意：${warnParts.join('；')}。`] : []),
      ];
      for (const [i, item] of (audit.items || []).entries()) {
        const url = safeHttpsUrl(item.canonical?.url);
        lines.push(`### [${i + 1}] ${escMdLabel(item.key)} · ${auditStatusLabel[item.status] || item.status}${item.doi_completed ? ' · 已补齐 DOI' : ''}`,
          escMdLabel(item.reason || ''),
          url ? `核验链接：[${escMdLabel(item.canonical?.title || url)}](<${url}>)` : '');
      }
      if (audit.completed_references) {
        lines.push('### 补齐 DOI 后的规范参考文献列表', '```text\n' + audit.completed_references + '\n```');
      }
      if (audit.corrected_bibtex) {
        lines.push('### 修正后的 BibTeX', '```bibtex\n' + audit.corrected_bibtex.replace(/```/g, '\\`\\`\\`') + '\n```');
      }
      return lines.filter(Boolean).join('\n\n');
    }
    async function save(record, reviewId) {
      const name = '有据可查-' + reviewId + '.md';
      if (window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }] });
        const out = await handle.createWritable();
        await out.write(record);
        await out.close();
        return '核对记录已保存';
      }
      const url = URL.createObjectURL(new Blob([record], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url; link.download = name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return '已开始下载核对记录';
    }
    const REVIEW_IDX_KEY = 'bear-review/__keys';
    function readReviewState(key) {
      try { const raw = localStorage.getItem(key); if (raw != null) return JSON.parse(raw) || {}; } catch {}
      try { const raw = sessionStorage.getItem(key); if (raw != null) return JSON.parse(raw) || {}; } catch {}
      return {};
    }
    function writeReviewState(key, val) {
      const json = JSON.stringify(val);
      try {
        localStorage.setItem(key, json);
        const list = (JSON.parse(localStorage.getItem(REVIEW_IDX_KEY) || '[]') || []).filter(k => k !== key);
        list.push(key);
        while (list.length > 64) { const drop = list.shift(); if (drop && drop.startsWith('bear-review/')) localStorage.removeItem(drop); }
        localStorage.setItem(REVIEW_IDX_KEY, JSON.stringify(list));
      } catch {
        try { sessionStorage.setItem(key, json); } catch {}
      }
    }
    function Sheet({ review, open, sessionId, onStateChange }) {
      const storageKey = 'bear-review/' + sessionId + '/' + review.id;
      const [states, setStates] = useState(() => readReviewState(storageKey));
      const [message, setMessage] = useState('');
      const persist = next => {
        setStates(next);
        writeReviewState(storageKey, next);
        onStateChange?.();
      };
      const update = (i, delta) => persist({ ...states, [i]: { ...states[i], ...delta } });
      const acceptAllVerified = () => {
        const next = { ...states };
        review.items.forEach((it, idx) => {
          if (it.decision !== 'unverified' && Boolean(it.revision) && next[idx]?.edit == null) {
            next[idx] = { ...next[idx], accepted: true, edit: null };
          }
        });
        persist(next);
        setMessage('已一键采纳全部已核实改写');
      };
      async function act(fn) {
        try { setMessage(await fn()); }
        catch (err) { setMessage(err.name === 'AbortError' ? '已取消保存' : '操作未完成：' + err.message); }
      }
      const copy = (text, okMsg = '已复制') => act(async () => { await navigator.clipboard.writeText(text); return okMsg; });
      const output = reviewMarkdown(review, states);
      const unverifiedCount = review.items.filter(it => it.decision === 'unverified').length;
      const verifiedTotal = review.items.length - unverifiedCount;
      const accepted = review.items.filter((it, i) => isItemAccepted(it, states[i])).length;
      const pendingRevises = review.items.filter((it, i) => it.decision === 'revise' && Boolean(it.revision) && states[i]?.edit == null && !isItemAccepted(it, states[i])).length;
      const dirtyCount = review.items.filter((it, i) => states[i]?.edit != null && states[i].edit !== it.revision).length;
      const chunkBadge = Number.isInteger(review.chunk_index) && Number.isInteger(review.chunk_total) ? ` · 第 ${review.chunk_index}/${review.chunk_total} 段` : '';
      return h('article', { className: 'bear-review', 'aria-label': '稿句核对' }, h('style', null, css),
        h('h3', null, '稿句核对' + chunkBadge),
        h('small', null, `已就绪 ${accepted} / ${verifiedTotal} 句已核实` + (unverifiedCount > 0 ? ` · 待核实 ${unverifiedCount} 句` : '') + (review.source_file ? ` · 文件：${review.source_file}` : '')),
        review.items.map((item, i) => {
          const state = states[i] || {}, editable = item.decision !== 'unverified' && Boolean(item.revision);
          const itemAcc = isItemAccepted(item, state);
          const editing = state.edit != null, dirty = editing && state.edit !== item.revision;
          const follow = '请重新核对这句稿件：「' + (state.edit ?? item.original) + '」。论文来源：' +
            (state.source || item.evidence.map(r => safeHttpsUrl(r.url) || ('本地文献：' + (r.title || place(r)))).join('、') || '（请补充 DOI 或论文链接）');
          return h('section', { key: i, className: 'sentence', ...(item.decision === 'unverified' ? { 'data-risk': 'warn' } : {}) },
            h('strong', null, (review.items.length > 1 ? '第 ' + (i + 1) + ' 句 · ' : '') + verdict[item.decision]),
            h('p', { className: 'manuscript' }, item.original), item.reason && h('small', null, item.reason),
            item.decision === 'revise' && !editing && h('p', { className: 'manuscript' }, changed(item.original, item.revision)),
            editing && h('textarea', { 'aria-label': '编辑稿句', value: state.edit,
              onChange: event => update(i, { edit: event.target.value, accepted: false }) }),
            dirty && h('p', { className: 'pending' }, '已编辑，待复核'),
            !item.evidence.length && h('input', { placeholder: '补充 DOI / 论文链接，或放入本地文献库', 'aria-label': '补充论文来源',
              value: state.source || '', onChange: event => update(i, { source: event.target.value }) }),
            h('div', { className: 'actions' },
              item.evidence.map((ref, j) => btn('核对原文 ' + (j + 1), () => open(review, i, j), { key: j })),
              editable && !dirty && item.decision === 'revise' && btn(itemAcc ? '撤销采纳' : '采纳此句', () => update(i, { accepted: !itemAcc, edit: null })),
              editable && btn(editing ? '取消编辑' : '编辑', () => update(i, { edit: editing ? null : item.revision, accepted: false })),
              editable && !dirty && btn('复制稿句', () => copy(item.revision)),
              (dirty || !editable) && btn('复制复核请求', () => copy(follow, '已复制复核请求'))));
        }),
        h('div', { className: 'actions' },
          pendingRevises > 0 && btn(`一键采纳全部改写（${pendingRevises} 句）`, acceptAllVerified),
          review.items.length > 1 && unverifiedCount === 0 && btn('复制已核段落', () => copy(output.paragraph, '已复制已核段落'), { disabled: accepted !== verifiedTotal || dirtyCount > 0 }),
          review.items.length > 1 && unverifiedCount > 0 && btn('复制修订稿（含待核实标记）', () => copy(output.annotatedParagraph, '已复制带标记修订稿')),
          review.items.length > 1 && unverifiedCount > 0 && accepted > 0 && btn(`仅复制已核实句（${accepted} 句）`, () => copy(output.verifiedOnlyParagraph, '已复制已核实句')),
          btn('保存核对记录', () => act(() => save(output.record, review.id)))),
        Array.isArray(review.related_clues) && review.related_clues.length > 0 && h('section', { className: 'bear-clues', 'aria-label': '可能遗漏的关键文献与反方线索' },
          h('strong', null, '可能遗漏的关键文献 / 反方线索'),
          h('ul', null, review.related_clues.map((clue, idx) => {
            const href = safeHttpsUrl(clue.url);
            const tag = ({ seminal: '基石文献', counter: '反方线索', replication: '独立复验' })[clue.kind] || '相关线索';
            const clueTone = ({ counter: 'warn', replication: 'info' })[clue.kind] || undefined;
            return h('li', { key: clue.url + idx },
              h('span', { className: 'bear-badge', ...(clueTone ? { 'data-tone': clueTone } : {}) }, tag),
              href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, displayTitle(clue.title || href)) : displayTitle(clue.title || ''),
              clue.year && h('small', null, '（' + clue.year + (clue.venue ? ' · ' + clue.venue : '') + '）'),
              clue.note && h('small', null, clue.note));
          })),
          review.deep_review_handoff && h('small', { className: 'pending' }, '提示：已检出反方线索，如需更深入的反方证据核查报告，可用 bear-counter / bear-review 技能进一步深挖。')),
        h('small', { role: 'status' }, message));
    }
    function BatchAuditCard({ audit }) {
      const [message, setMessage] = useState('');
      const s = audit.summary || {};
      const copyText = async (text, msg) => {
        try { await navigator.clipboard.writeText(text); setMessage(msg); }
        catch (err) { setMessage('复制失败：' + err.message); }
      };
      const saveBatch = async () => {
        try { setMessage(await save(batchAuditMarkdown(audit), 'batch-' + audit.id)); }
        catch (err) { setMessage(err.name === 'AbortError' ? '已取消保存' : '操作未完成：' + err.message); }
      };
      const cov = s.claim_check_coverage;
      const warnParts = [
        audit.status === 'partial' && '超时部分返回',
        s.unverified > 0 && `待核实 ${s.unverified}`,
        Array.isArray(audit.linked_bib_files) && audit.linked_bib_files.length > 0 && `关联 ${audit.linked_bib_files.join(', ')}`,
        s.doi_completed > 0 && `自动补齐 DOI ${s.doi_completed} 条`,
        s.abstracts_enriched > 0 && `补齐摘要 ${s.abstracts_enriched} 条`,
        Array.isArray(audit.expanded_tex_files) && audit.expanded_tex_files.length > 0 && `展开子章节 ${audit.expanded_tex_files.length} 个`,
        s.claim_mismatch > 0 && `疑似张冠李戴 ${s.claim_mismatch} 条`,
        cov && `正文对位 ${cov.entries_checked_against_abstract} 篇（多引跳过 ${cov.skipped_multi_citation_sentences} 句）`,
        s.truncated_entries > 0 && `已核前 ${s.total ?? 0} 条（共 ${s.detected_total ?? (s.total + s.truncated_entries)} 条，剩余 ${s.truncated_entries} 条待续审）`,
        s.unprocessed > 0 && `${s.unprocessed} 条中断待续审`,
        s.omitted_for_size > 0 && `${s.omitted_for_size} 条折叠`,
      ].filter(Boolean);
      const highRiskParts = [
        s.retracted > 0 && `已撤稿 ${s.retracted}`,
        s.fabricated_doi > 0 && `疑似编造 DOI ${s.fabricated_doi}`,
      ].filter(Boolean);
      const remToAudit = Number.isInteger(s.next_offset) ? Math.max(0, (s.detected_total ?? 0) - s.next_offset) : 0;
      const nextOffsetPrompt = Number.isInteger(s.next_offset) && remToAudit > 0
        ? `请继续调用 bear_review（audit_mode="batch_citations", source_format="${audit.source_format || 'auto'}", offset=${s.next_offset}）核对上一份参考文献中剩余的 ${remToAudit} 条引用。`
        : '';
      return h('article', { className: 'bear-review', 'aria-label': '参考文献批量核对' }, h('style', null, css),
        h('h3', null, '参考文献批量核对（' + (audit.source_format || 'auto') + '）'),
        h('small', null,
          `共 ${s.total ?? 0} 条 · 已核验 ${s.verified ?? 0} · 问题 ${s.issues ?? 0}` + (audit.source_file ? ` · 文件：${audit.source_file}` : '') + (audit.report_artifacts?.report_path ? ` · 报告：${audit.report_artifacts.report_path}` : '') + (warnParts.length ? ` · ${warnParts.join(' · ')}` : ''),
          highRiskParts.length > 0 && h('span', { className: 'bear-summary-alert' }, `（高危：${highRiskParts.join('，')}）`)),
        (audit.items || []).map((item, i) => {
          const href = safeHttpsUrl(item.canonical?.url);
          const riskAttr = (item.status === 'retracted' || item.status === 'fabricated_doi')
            ? 'high'
            : (item.status === 'claim_mismatch' ? 'warn' : undefined);
          const tone = auditStatusTone[item.status];
          return h('section', { key: item.key + i, className: 'sentence', ...(riskAttr ? { 'data-risk': riskAttr } : {}) },
            h('span', { className: 'bear-badge', ...(tone ? { 'data-tone': tone } : {}) }, auditStatusLabel[item.status] || item.status),
            item.doi_completed && h('span', { className: 'bear-badge', 'data-tone': 'ok' }, '已补齐 DOI'),
            h('strong', null, item.key),
            item.reason && h('p', null, item.reason),
            (href || item.corrected_bibtex) && h('div', { className: 'actions' },
              href && h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, displayTitle(item.canonical?.title || '查看官方记录')),
              item.corrected_bibtex && btn('复制单条 BibTeX', () => copyText(item.corrected_bibtex, '已复制 BibTeX'))));
        }),
        h('div', { className: 'actions' },
          nextOffsetPrompt && btn(`复制续审剩余 ${remToAudit} 条指令`, () => copyText(nextOffsetPrompt, '已复制续审指令')),
          audit.completed_references && btn('复制补齐 DOI 引文列表', () => copyText(audit.completed_references, '已复制补齐 DOI 后的引文列表')),
          audit.corrected_bibtex && btn('复制全部修正 BibTeX', () => copyText(audit.corrected_bibtex, '已复制全部 BibTeX')),
          btn('保存批量核对记录', saveBatch)),
        h('small', { role: 'status' }, message));
    }
    // DSH normalizes direct calls and nested PTC calls into the same chat
    // tree. Trust the tool named on the result, never JSON from a wrapper.
    function mergeBatchAudits(prev, next) {
      const prevOff = prev?.summary?.offset ?? 0;
      const nextOff = next?.summary?.offset ?? 0;
      if (!prev || prev.format !== 'crosscheck.batch_audit.v1' || prevOff === nextOff) return next;
      const chunks = [...(prev._batches || [{ offset: prevOff, payload: prev }]).filter(b => b.offset !== nextOff), { offset: nextOff, payload: next }]
        .sort((a, b) => a.offset - b.offset);
      const items = chunks.flatMap(b => b.payload.items || []);
      const count = st => items.filter(i => i.status === st).length;
      const lastSum = chunks[chunks.length - 1].payload.summary || {};
      const verified = count('verified'), retracted = count('retracted'), fabricated = count('fabricated_doi');
      const preSup = count('preprint_superseded'), claimMis = count('claim_mismatch');
      const mismatch = count('author_year_mismatch') + count('title_mismatch'), unverified = count('unverified');
      const doiComp = items.filter(i => i.doi_completed).length;
      return {
        ...next,
        _batches: chunks,
        items,
        corrected_bibtex: chunks.map(b => b.payload.corrected_bibtex).filter(Boolean).join('\n\n'),
        completed_references: chunks.map(b => b.payload.completed_references).filter(Boolean).join('\n'),
        summary: {
          ...lastSum,
          offset: chunks[0].offset,
          total: items.length,
          verified,
          issues: preSup + fabricated + mismatch + claimMis + retracted,
          preprint_superseded: preSup,
          fabricated_doi: fabricated,
          mismatch,
          unverified,
          ...(retracted > 0 ? { retracted } : {}),
          ...(claimMis > 0 ? { claim_mismatch: claimMis } : {}),
          ...(doiComp > 0 ? { doi_completed: doiComp } : {}),
        },
      };
    }
    const turnKey = 'crosscheck-review';
    function turnEvidence(turn) {
      let previous = [], value = { papers: [], review: null, reviews: [] };
      return snapshot => {
        const roots = snapshot.locations.getTurn(turn).map(key => snapshot.nodes.get(key))
          .filter(node => node?.kind === 'tool-call').map(node => node.data.root);
        if (roots.length === previous.length && roots.every((root, index) => root === previous[index])) return value;
        previous = roots;
        const papers = new Map();
        const reviewsByDraft = new Map();
        function visit(block) {
          if (block?.kind === 'tool-result' && !block.isError && ['bear_search', 'bear_review'].includes(block.name)) {
            let payload;
            try { payload = JSON.parse(block.content.find(part => part.type === 'text').text); } catch { /* no usable result */ }
            if (block.name === 'bear_review' && payload?.ok && (payload.format === 'crosscheck.review.v1' || payload.format === 'crosscheck.batch_audit.v1')) {
              const groupKey = payload.format + ':' + (payload.draft_key || payload.draft || payload.id || reviewsByDraft.size);
              reviewsByDraft.set(groupKey, payload.format === 'crosscheck.batch_audit.v1' ? mergeBatchAudits(reviewsByDraft.get(groupKey), payload) : payload);
            }
            if (block.name === 'bear_search' && Array.isArray(payload?.results)) {
              for (const hit of payload.results) {
                if (!hit?.title || hit.citable === false || SUPP_TITLE_RE.test(hit.title.trim())) continue;
                let url;
                try { url = new URL(hit.doi ? 'https://doi.org/' + hit.doi : hit.url); } catch { continue; }
                if (url.protocol !== 'https:' || url.username || url.password) continue;
                const key = hit.doi?.toLowerCase() || url.href;
                if (!papers.has(key)) papers.set(key, { key, url: url.href, title: hit.title, year: hit.year, venue: hit.venue,
                  retracted: Boolean(hit.retracted || hit.publication_status === 'retracted'),
                  preprint: hit.publication_status === 'preprint', scope: hit.claim_scope, studyType: hit.study_signals?.study_type });
              }
            }
          }
          for (const child of block?.subCalls ?? []) visit(child);
        }
        roots.forEach(visit);
        const reviews = [...reviewsByDraft.values()];
        const rankPaper = p => (p.scope === 'metadata_only' && !p.venue ? 2 : p.studyType === 'protocol' ? 1 : (p.scope === 'abstract' || p.scope === 'fulltext') ? 0 : 1);
        const allPapers = [...papers.values()].sort((a, b) => rankPaper(a) - rankPaper(b));
        value = { papers: allPapers.slice(0, 60), totalPapers: allPapers.length, review: reviews[reviews.length - 1] ?? null, reviews };
        return value;
      };
    }
    // Decode individual character references only. Article titles remain plain
    // React text, including any markup-like content supplied by an index.
    function displayTitle(title) {
      return title.replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/gi, entity => {
        const decoder = document.createElement('textarea');
        decoder.innerHTML = entity;
        return decoder.value;
      });
    }
    function Papers({ papers, totalPapers }) {
      const [expanded, setExpanded] = useState(false);
      const hasNonArticle = papers.some(p => p.studyType === 'protocol' || p.scope === 'structured_registry');
      const total = Math.max(papers.length, Number.isInteger(totalPapers) ? totalPapers : 0);
      const visible = expanded ? papers : papers.slice(0, 12);
      const hiddenCount = papers.length - visible.length;
      return h('details', { className: 'bear-review bear-papers' }, h('style', null, css),
        h('summary', null, hasNonArticle ? '查看检索到的文献' : '查看检索到的论文', h('small', null, ' · ' + total + ' 篇')),
        h('p', null, '以下为本轮检索去重后的相关文献' + (total > papers.length ? `（共 ${total} 篇，展示前 ${papers.length} 篇）` : '') + '，回答实际引用的出处以正文标注为准。'),
        h('ol', null, visible.map(paper => h('li', { key: paper.key },
          paper.retracted && h('span', { className: 'bear-badge', 'data-tone': 'danger' }, '已撤稿'),
          h('a', { href: paper.url, target: '_blank', rel: 'noopener noreferrer' }, displayTitle(paper.title)),
          h('small', null, [paper.year, paper.venue, paper.retracted && '官方记录已撤稿', paper.preprint && '预印本', paper.studyType === 'protocol' && '实验方案',
            ({ abstract: '含摘要', metadata_only: '仅题录', discovery_only: '文献线索', structured_registry: '注册记录', fulltext: '全文' })[paper.scope]
          ].filter(Boolean).join(' · '))))),
        papers.length > 12 && h('div', { className: 'actions' },
          btn(expanded ? '收起至前 12 篇' : '展开其余 ' + hiddenCount + ' 篇', () => setExpanded(x => !x))));
    }
    function unwrapRemote(res) {
      if (res && typeof res === 'object' && typeof res.ok === 'boolean') {
        if (!res.ok) throw new Error(res.error?.message || res.error?.code || '读取或保存密钥失败，请稍后重试');
        return res.value;
      }
      return res;
    }
    const SOURCE_NAMES = { 'user-env': '桌面凭据', env: '环境变量', file: '凭据文件', config: '配置文件' };
    function credHint(info) {
      if (!info) return '状态未知';
      if (!info.configured) return '未配置';
      const src = info.source ? ('来源：' + (SOURCE_NAMES[info.source] || info.source)) : '';
      return ['已配置', src, info.masked].filter(Boolean).join(' · ');
    }
    function BundleConfig({ configForms, remote }) {
      const form = React.useMemo(() => configForms?.get?.('bear-crosscheck'), [configForms]);
      const [snap, setSnap] = useState(() => form?.getSnapshot?.() ?? { status: 'unavailable', writable: false });
      const [draft, setDraft] = useState({});
      const [secrets, setSecrets] = useState({});
      const [creds, setCreds] = useState({});
      const [saving, setSaving] = useState(false);
      const [notice, setNotice] = useState('');
      const refreshCreds = React.useCallback(async () => {
        if (!remote?.credentials?.describe) return;
        try { setCreds(unwrapRemote(await remote.credentials.describe(CRED_REFS)) || {}); } catch {}
      }, [remote]);
      useEffect(() => {
        if (!form?.subscribe) return;
        setSnap(form.getSnapshot());
        return form.subscribe(() => setSnap(form.getSnapshot()));
      }, [form]);
      useEffect(() => {
        void refreshCreds();
        const off = remote?.$on?.('credentials/reference-updated', () => { void refreshCreds(); });
        return typeof off === 'function' ? off : undefined;
      }, [remote, refreshCreds]);
      const r = snap.value?.retrieval || {};
      const sm = r.bohr || {};
      const tier = draft.tier ?? r.tier ?? 'keyless';
      const depth = draft.depth ?? r.depth ?? 'standard';
      const smMode = draft.mode ?? sm.mode ?? 'auto';
      const smPolicy = draft.policy ?? sm.policy ?? 'gap_or_deep';
      const smPref = draft.preference ?? sm.preference ?? 'auto';
      const smPay = draft.payment_source ?? sm.payment_source ?? 'auto';
      const localLib = r.local_library || {};
      const localEnabled = draft.local_enabled ?? (localLib.enabled !== false);
      const localDirsText = draft.local_dirs ?? (Array.isArray(localLib.dirs) ? localLib.dirs.join('\n') : '');
      const localAttachText = draft.attachment_roots ?? (Array.isArray(localLib.attachment_roots) ? localLib.attachment_roots.join('\n') : '');
      const zoteroBib = draft.zotero_bib ?? (localLib.zotero_bib || '');
      const zoteroApi = draft.zotero_api ?? (localLib.zotero_api === true);
      const localMaxFiles = draft.local_max_files ?? localLib.max_files ?? 200;
      const wsRootsText = draft.workspace_roots ?? (Array.isArray(snap.value?.storage?.workspace_roots) ? snap.value.storage.workspace_roots.join('\n') : '');
      const splitLines = v => String(v).split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
      const canSaveCfg = snap.status === 'ready' && snap.writable !== false && Object.keys(draft).length > 0;
      const hasSecretInput = CRED_REFS.some(ref => Boolean((secrets[ref] || '').trim()));
      const setField = (k, v) => { setNotice(''); setDraft(d => ({ ...d, [k]: v })); };
      const setSecret = (ref, v) => {
        setNotice('');
        setSecrets(s => ({ ...s, [ref]: v }));
        if (['BEAR_BOHRIUM_ACCESS_KEY', 'BEAR_EXA_API_KEYS', 'BEAR_PARALLEL_API_KEYS'].includes(ref) && v.trim() && tier !== 'paid') {
          setDraft(d => ({ ...d, tier: 'paid' }));
        }
      };
      async function onSave() {
        setSaving(true);
        setNotice('');
        try {
          for (const ref of CRED_REFS) {
            const raw = (secrets[ref] || '').trim();
            if (raw && remote?.credentials?.set) unwrapRemote(await remote.credentials.set(ref, raw));
          }
          if (form && snap.writable !== false && Object.keys(draft).length) {
            const ops = [];
            if (draft.tier !== undefined) ops.push({ op: 'set', path: ['retrieval', 'tier'], value: draft.tier });
            if (draft.depth !== undefined) ops.push({ op: 'set', path: ['retrieval', 'depth'], value: draft.depth });
            if (draft.local_enabled !== undefined) ops.push({ op: 'set', path: ['retrieval', 'local_library', 'enabled'], value: Boolean(draft.local_enabled) });
            if (draft.local_dirs !== undefined) {
              ops.push({ op: 'set', path: ['retrieval', 'local_library', 'dirs'], value: splitLines(draft.local_dirs) });
            }
            if (draft.attachment_roots !== undefined) {
              ops.push({ op: 'set', path: ['retrieval', 'local_library', 'attachment_roots'], value: splitLines(draft.attachment_roots) });
            }
            if (draft.zotero_bib !== undefined) {
              ops.push({ op: 'set', path: ['retrieval', 'local_library', 'zotero_bib'], value: String(draft.zotero_bib).trim() || null });
            }
            if (draft.zotero_api !== undefined) ops.push({ op: 'set', path: ['retrieval', 'local_library', 'zotero_api'], value: Boolean(draft.zotero_api) });
            if (draft.workspace_roots !== undefined) {
              ops.push({ op: 'set', path: ['storage', 'workspace_roots'], value: splitLines(draft.workspace_roots) });
            }
            if (draft.local_max_files !== undefined) {
              ops.push({ op: 'set', path: ['retrieval', 'local_library', 'max_files'], value: draft.local_max_files });
            }
            for (const k of ['mode', 'policy', 'preference', 'payment_source']) {
              if (draft[k] !== undefined) ops.push({ op: 'set', path: ['retrieval', 'bohr', k], value: draft[k] });
            }
            if (ops.length) {
              const ok = await form.mutate(ops, snap.revision);
              if (!ok) throw new Error('当前环境无法写入设置，请刷新页面后重试');
            }
          }
          setDraft({});
          setSecrets({});
          await refreshCreds();
          setNotice('设置已保存，下次检索立即生效');
        } catch (err) {
          setNotice('保存失败：' + (err?.message || String(err)));
        } finally {
          setSaving(false);
        }
      }
      async function onUnset(ref) {
        if (!remote?.credentials?.unset) return;
        setSaving(true);
        setNotice('');
        try {
          await unwrapRemote(await remote.credentials.unset(ref));
          await refreshCreds();
          setNotice('已清除已保存的密钥（' + ref + '）');
        } catch (err) {
          setNotice('清除失败：' + (err?.message || String(err)));
        } finally {
          setSaving(false);
        }
      }
      const selectField = (labelText, value, onChange, opts) => h('label', null, labelText,
        h('select', { value, disabled: saving || snap.writable === false, onChange: e => onChange(e.target.value) },
          opts.map(([v, text]) => h('option', { key: v, value: v }, text))));
      const secretRow = (ref, labelText, placeholder) => h('label', { key: ref }, labelText,
        h('div', { className: 'row' },
          h('input', { type: 'password', autoComplete: 'off', placeholder, value: secrets[ref] || '',
            disabled: saving, onChange: e => setSecret(ref, e.target.value) }),
          creds[ref]?.configured && creds[ref]?.writable && btn('清除', () => onUnset(ref), { disabled: saving })),
        h('small', null, ref + ' · ' + credHint(creds[ref])));
      return h('section', { className: 'bear-cfg', 'aria-label': '有据可查检索设置' }, h('style', null, css),
        h('h4', null, '检索与密钥设置'),
        h('div', { className: 'grid' },
          selectField('检索模式', tier, v => setField('tier', v), [
            ['keyless', '公开学术库（免密钥，默认）'],
            ['standard', '公开学术库 + 免费提速密钥'],
            ['paid', '进阶检索（推荐接入玻尔 CLI）'],
          ]),
          selectField('检索深度', depth, v => setField('depth', v), [
            ['quick', '快速核查（耗时短）'],
            ['standard', '常规检索（默认）'],
            ['deep', '深度检索（扩展检索词与补充源）'],
          ])),
        secretRow('BEAR_BOHRIUM_ACCESS_KEY', '玻尔 AccessKey（推荐，填入后自动开启进阶检索）', '粘贴玻尔 AccessKey；留空则保留当前已存密钥'),
        h('div', { className: 'grid' },
          selectField('玻尔 CLI 检索规格', smMode, v => setField('mode', v), [
            ['auto', '自动（推荐：日常轻量、深度升均衡）'],
            ['ultra_low', '极速（最快，省额度）'],
            ['low', '轻量（较快）'],
            ['mid', '均衡'],
            ['high', '深度（覆盖最广，耗时较长）'],
          ]),
          selectField('玻尔 CLI 调用时机', smPolicy, v => setField('policy', v), [
            ['gap_or_deep', '公开库优先，深度/中文零命中时补充（默认）'],
            ['primary', '每次检索直接启用'],
          ]),
          selectField('文献语言偏好', smPref, v => setField('preference', v), [
            ['auto', '跟随提问语言（默认）'],
            ['English', '英文文献优先'],
            ['Chinese', '中文文献优先'],
            ['default', '平台默认策略'],
          ]),
          selectField('玻尔扣费顺序', smPay, v => setField('payment_source', v), [
            ['auto', '优先抵扣免费额度与光子（默认）'],
            ['photon', '仅使用光子'],
            ['balance', '仅使用账户余额'],
          ])),
        h('details', null,
          h('summary', null, '本地 PDF / Zotero 文献库（可选，免联网精读）'),
          h('div', { className: 'actions' },
            h('label', { className: 'chk' },
              h('input', { type: 'checkbox', checked: Boolean(localEnabled), disabled: saving || snap.writable === false,
                onChange: e => setField('local_enabled', e.target.checked) }),
              '启用本地文献库检索'),
            h('label', { className: 'chk' },
              h('input', { type: 'checkbox', checked: Boolean(zoteroApi), disabled: saving || snap.writable === false,
                onChange: e => setField('zotero_api', e.target.checked) }),
              'Zotero 7 本地 API 直连（127.0.0.1:23119）')),
          h('div', { className: 'grid' },
            h('label', null, '本地 PDF 文件夹路径（每行一个或逗号分隔）',
              h('textarea', { rows: 2, placeholder: '~/Papers 或 /Users/you/Papers', value: localDirsText,
                disabled: saving || snap.writable === false, onChange: e => setField('local_dirs', e.target.value) }),
              h('small', null, '扫描并索引所列目录内的 PDF；仅在精读具体论文时按需解析全文')),
            h('label', null, 'Zotero 导出的 .bib 路径（可选）',
              h('input', { type: 'text', placeholder: '~/Documents/library.bib', value: zoteroBib,
                disabled: saving || snap.writable === false, onChange: e => setField('zotero_bib', e.target.value) }),
              h('small', null, '解析条目标题、DOI、摘要与同目录受控 PDF 附件')),
            h('label', null, '外部附件授权目录（可选，如 ~/Zotero/storage）',
              h('textarea', { rows: 2, placeholder: '~/Zotero/storage', value: localAttachText,
                disabled: saving || snap.writable === false, onChange: e => setField('attachment_roots', e.target.value) }),
              h('small', null, '仅放行 .bib 引用的附件文件，不自动扫描整个目录')),
            h('label', null, '本地 PDF 索引上限（1–2000 篇）',
              h('input', { type: 'number', min: 1, max: 2000, step: 50, value: String(localMaxFiles),
                disabled: saving || snap.writable === false,
                onChange: e => { const n = Math.trunc(Number(e.target.value)); setField('local_max_files', Number.isFinite(n) && n >= 1 ? Math.min(2000, n) : 200); } }),
              h('small', null, '默认 200 篇，按文件修改时间增量更新索引')),
            h('label', null, '工作区授权目录（可选，用于直读稿件与导出核验报告）',
              h('textarea', { rows: 2, placeholder: '~/Papers/manuscript-project', value: wsRootsText,
                disabled: saving || snap.writable === false, onChange: e => setField('workspace_roots', e.target.value) }),
              h('small', null, '每行一个目录；bear_review 传 file_path / report_path 时仅放行这些目录')))),
        h('details', null,
          h('summary', null, '自定义搜索引擎与全文抓取（Exa / Parallel / Firecrawl / 免费提速密钥）'),
          h('div', { className: 'grid' },
            secretRow('BEAR_EXA_API_KEYS', 'Exa API Key（高质量学术论文与指定站点检索）', '留空则保留当前已存密钥'),
            secretRow('BEAR_PARALLEL_API_KEYS', 'Parallel API Key（高质量学术网页检索）', '留空则保留当前已存密钥'),
            secretRow('BEAR_FIRECRAWL_API_KEY', 'Firecrawl API Key（可选，抓取网页论文全文 Markdown）', '留空则保留当前已存密钥'),
            secretRow('BEAR_S2_API_KEYS', 'Semantic Scholar API Key（免费提速）', '留空则保留当前已存密钥'),
            secretRow('BEAR_NCBI_API_KEY', 'NCBI PubMed API Key（免费提速）', '留空则保留当前已存密钥'),
            secretRow('BEAR_OPENALEX_API_KEYS', 'OpenAlex API Key（免费提速）', '留空则保留当前已存密钥'))),
        h('div', { className: 'actions' },
          h('button', { type: 'button', className: 'primary', disabled: saving || (!canSaveCfg && !hasSecretInput), onClick: onSave }, saving ? '保存中…' : '保存设置'),
          btn('放弃修改', () => { setDraft({}); setSecrets({}); setNotice(''); }, { disabled: saving || (!Object.keys(draft).length && !hasSecretInput) })),
        notice && h('small', { role: 'status' }, notice));
    }
    function SectionSummaryBar({ sectionId, chunks, sessionId }) {
      const [msg, setMsg] = useState('');
      const sorted = [...chunks].sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0));
      const readState = r => readReviewState('bear-review/' + sessionId + '/' + r.id);
      const outs = sorted.map(r => ({ r, st: readState(r), md: reviewMarkdown(r, readState(r)) }));
      const totalItems = sorted.reduce((sum, r) => sum + (r.items?.length ?? 0), 0);
      const unverified = sorted.reduce((sum, r) => sum + (r.items ?? []).filter(it => it.decision === 'unverified').length, 0);
      const verifiedTotal = totalItems - unverified;
      const accepted = outs.reduce((sum, { r, st }) => sum + (r.items ?? []).filter((it, i) => isItemAccepted(it, st[i])).length, 0);
      const dirty = outs.reduce((sum, { r, st }) => sum + (r.items ?? []).filter((it, i) => st[i]?.edit != null && st[i].edit !== it.revision).length, 0);
      const expectedTotal = Math.max(sorted.length, ...sorted.map(r => Number.isInteger(r.chunk_total) ? r.chunk_total : 0));
      const seenIndices = new Set(sorted.map((r, idx) => r.chunk_index ?? (idx + 1)));
      const missingIndices = [];
      for (let k = 1; k <= expectedTotal; k++) if (!seenIndices.has(k)) missingIndices.push(k);
      const hasAllChunks = sorted.length === expectedTotal && missingIndices.length === 0;
      const copy = async (text, ok) => { try { await navigator.clipboard.writeText(text); setMsg(ok); } catch (e) { setMsg('复制失败：' + e.message); } };
      const saveSec = async () => {
        const joined = `# 有据可查 · 长节核对汇总（${sectionId}）\n\n` + outs.map(({ r, md }, idx) => `## 第 ${r.chunk_index ?? idx + 1} 段\n\n${md.record}`).join('\n\n---\n\n');
        try { setMsg(await save(joined, 'section-' + sectionId)); } catch (e) { setMsg(e?.name === 'AbortError' ? '已取消保存' : '导出失败：' + e.message); }
      };
      return h('section', { className: 'bear-review', 'aria-label': '长段落整节汇总' }, h('style', null, css),
        h('strong', null, `整节汇总（${sectionId}） · 已审 ${sorted.length}/${expectedTotal} 段` + (!hasAllChunks && missingIndices.length ? `（尚缺第 ${missingIndices.join('、')} 段）` : '')),
        h('small', { style: { display: 'block' } }, `共 ${totalItems} 句 · 已就绪 ${accepted} / ${verifiedTotal} 句已核实` + (unverified > 0 ? ` · 待核实 ${unverified} 句` : '')),
        h('div', { className: 'actions' },
          unverified === 0 && btn('复制整节已核段落', () => copy(outs.map(o => o.md.paragraph).join('\n\n'), '已复制整节已核段落'), { disabled: !hasAllChunks || accepted !== verifiedTotal || dirty > 0 }),
          unverified > 0 && hasAllChunks && btn('复制整节修订稿（含待核实标记）', () => copy(outs.map(o => o.md.annotatedParagraph).join('\n\n'), '已复制整节修订稿')),
          unverified > 0 && accepted > 0 && btn(`仅复制整节已核实句（${accepted} 句）`, () => copy(outs.map(o => o.md.verifiedOnlyParagraph).filter(Boolean).join(' '), '已复制整节已核实句')),
          btn('导出整节核对记录', saveSec)),
        msg && h('small', { role: 'status' }, msg));
    }
    function Tail({ turn, open, sessionId, useChat }) {
      const select = React.useMemo(() => turnEvidence(turn.turn), [turn.turn]);
      const { reviews, review, papers, totalPapers } = useChat(select);
      const [exportMsg, setExportMsg] = useState('');
      const [, setTick] = useState(0);
      const list = Array.isArray(reviews) && reviews.length ? reviews : (review ? [review] : []);
      if (list.length) {
        const sections = new Map();
        for (const r of list) {
          if (r.format === 'crosscheck.review.v1' && r.section_id) {
            sections.set(r.section_id, [...(sections.get(r.section_id) || []), r]);
          }
        }
        const multiSections = [...sections.entries()].filter(([, arr]) => arr.length >= 2);
        const exportAll = async () => {
          const joined = list.map(r => {
            if (r.format === 'crosscheck.batch_audit.v1') return batchAuditMarkdown(r);
            const stored = readReviewState('bear-review/' + sessionId + '/' + r.id);
            return reviewMarkdown(r, stored).record;
          }).join('\n\n---\n\n');
          try { setExportMsg(await save(joined, 'turn-' + list[0].id)); }
          catch (err) { setExportMsg(err?.name === 'AbortError' ? '已取消保存' : '导出失败：' + (err?.message || String(err))); }
        };
        return h('div', { className: 'bear-stack' },
          multiSections.map(([sid, arr]) => h(SectionSummaryBar, { key: 'sec-' + sid, sectionId: sid, chunks: arr, sessionId })),
          list.map(item => item.format === 'crosscheck.batch_audit.v1'
            ? h(BatchAuditCard, { key: item.id, audit: item })
            : h(Sheet, { key: item.id, review: item, open, sessionId, onStateChange: () => setTick(t => t + 1) })),
          list.length > 1 && !multiSections.length && h('div', { className: 'actions' },
            btn('导出本轮全部核对记录（' + list.length + ' 组）', exportAll),
            exportMsg && h('small', { role: 'status' }, exportMsg)));
      }
      return papers?.length ? h(Papers, { papers, totalPapers }) : null;
    }
    return { inject: ['slots', 'sidebarRightTabs', 'sidebarRight'], apply(ctx) {
      ctx.effect(() => ctx.sidebarRightTabs.register({ id, kind, title: () => '原文对照' }), 'bear: evidence tab');
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab', key: id,
      }, Pane)), 'bear: evidence pane');
      ctx.effect(() => ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail', id: turnKey, inject: sessionId => ({ sessionId,
          open: (review, row, index) => ctx.sidebarRight.openTab(kind, { params: { review, row, index } }),
        }),
      }, Tail)), 'bear: review card');
      ctx.inject?.(['configForms', 'remote', 'remote.credentials'], scoped => {
        const registerConfig = () => scoped.slots.inject('plugins.bundle.config', () => scoped.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-bear-crosscheck',
        }, props => h(BundleConfig, { ...props, configForms: scoped.configForms, remote: scoped.remote })));
        if (typeof scoped.effect === 'function') scoped.effect(registerConfig, 'bear: bundle config');
        else registerConfig();
      });
    } };
  },
});

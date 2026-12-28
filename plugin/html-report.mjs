/**
 * @fileoverview 单文件、零 CDN、零外链、带 SHA-256 CSP 的独立交互 HTML 核稿报告渲染器。
 *
 * 安全铁律：
 *   1. 数据置于 `<script type="application/json">` 并严格转义 `<`、`>`、`&`、U+2028、U+2029；
 *   2. 内联 `<style>` 与 `<script>` 为纯静态零插值常量，CSP 写入精确 SHA-256 哈希（无 `unsafe-inline`）；
 *   3. 客户端脚本 100% 使用 `document.createElement` + `textContent`，严禁任何 DOM HTML 拼接 API；
 *   4. 仅对 `https:` 且无内嵌凭据的 URL 渲染可点击外链；支持离线 `file://` 打开与复制降级。
 */
import { createHash } from 'node:crypto';
import { buildReportViewModel } from './report-model.mjs';

const escapeJsonForScript = obj => JSON.stringify(obj)
  .replace(/</g, '\\u003c')
  .replace(/>/g, '\\u003e')
  .replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

const escapeHtmlText = s => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const escapeHtmlAttr = s => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const cspSha256 = content => `sha256-${createHash('sha256').update(content, 'utf8').digest('base64')}`;

const STATIC_CSS = `
:root{--bg:#fbfaf7;--surface:#ffffff;--surface-alt:#f3f1ec;--ink:#1b1e23;--muted:#5c6370;--border:#e2ded5;--accent:#234e70;--ok:#1f6f4a;--ok-bg:#e8f5ee;--warn:#8f5500;--warn-bg:#fdf3e1;--bad:#9b2226;--bad-bg:#fbeaea;--radius:10px;--font:ui-sans-serif,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--surface:#191d22;--surface-alt:#21262d;--ink:#eaecef;--muted:#9aa3b2;--border:#2d343e;--accent:#7bb2e3;--ok:#6ed39f;--ok-bg:#162e23;--warn:#f0bc68;--warn-bg:#332612;--bad:#f28b8d;--bad-bg:#36191b}}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font-family:var(--font);font-size:15px;line-height:1.6;-webkit-font-smoothing:antialiased}
.wrap{max-width:980px;margin:0 auto;padding:28px 20px 64px}
header.top{border-bottom:1px solid var(--border);padding-bottom:18px;margin-bottom:20px}
.eyebrow{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin-bottom:6px;font-weight:600}
h1{margin:0 0 8px;font-size:24px;line-height:1.3;font-weight:700;overflow-wrap:anywhere}
.meta{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:13px;color:var(--muted)}
.meta code{font-family:var(--mono);font-size:12px;background:var(--surface-alt);padding:1px 6px;border-radius:4px;overflow-wrap:anywhere}
.banner-partial{background:var(--warn-bg);color:var(--warn);border:1px solid var(--warn);border-radius:var(--radius);padding:12px 14px;margin:16px 0;font-size:14px;font-weight:500}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:18px 0}
.kpi{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:12px 14px}
.kpi .label{font-size:12px;color:var(--muted);margin-bottom:2px}
.kpi .val{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
.kpi.is-bad .val{color:var(--bad)}.kpi.is-warn .val{color:var(--warn)}.kpi.is-ok .val{color:var(--ok)}
.cov-note{font-size:13px;color:var(--muted);background:var(--surface-alt);border-radius:8px;padding:10px 12px;margin:10px 0 18px}
.toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:12px;margin-bottom:16px}
.filters{display:flex;flex-wrap:wrap;gap:6px}
button{font:inherit;font-size:13px;border:1px solid var(--border);background:var(--surface);color:var(--ink);border-radius:7px;padding:6px 11px;cursor:pointer;transition:background .12s,border-color .12s}
button:hover{background:var(--surface-alt)}
button.active{background:var(--accent);color:#fff;border-color:var(--accent)}
@media (prefers-color-scheme:dark){button.active{color:#0f1419}}
button.primary{background:var(--accent);color:#fff;border-color:var(--accent);font-weight:600}
@media (prefers-color-scheme:dark){button.primary{color:#0f1419}}
input[type="search"],input[type="text"],textarea{font:inherit;font-size:13px;color:var(--ink);background:var(--bg);border:1px solid var(--border);border-radius:7px;padding:6px 10px}
input[type="search"]{min-width:210px;flex:1 1 210px;max-width:340px}
.list{display:flex;flex-direction:column;gap:12px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px;overflow-wrap:anywhere}
.card.is-bad{border-left:4px solid var(--bad)}.card.is-warn{border-left:4px solid var(--warn)}.card.is-ok{border-left:4px solid var(--ok)}
.card-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}
.idx{font-family:var(--mono);font-size:12px;color:var(--muted);font-weight:600}
.badge{display:inline-flex;align-items:center;font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid transparent}
.badge.bad{background:var(--bad-bg);color:var(--bad)}
.badge.warn{background:var(--warn-bg);color:var(--warn)}
.badge.ok{background:var(--ok-bg);color:var(--ok)}
.badge.muted{background:var(--surface-alt);color:var(--muted);border-color:var(--border)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:8px 0}
@media (max-width:700px){.cols{grid-template-columns:1fr}.wrap{padding:18px 12px 48px}}
.box{background:var(--surface-alt);border-radius:8px;padding:10px 12px;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}
.box .box-label{font-size:11px;font-weight:700;color:var(--muted);letter-spacing:.04em;margin-bottom:4px;text-transform:uppercase}
.reason{font-size:13.5px;color:var(--ink);margin:8px 0}
.ev-list{margin-top:8px;display:flex;flex-direction:column;gap:8px}
.ev-item{border-left:3px solid var(--border);padding:6px 10px;background:var(--bg);border-radius:0 6px 6px 0;font-size:13px}
.ev-meta{font-size:12px;color:var(--muted);margin-bottom:3px}
.ev-quote{margin:0;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.card-foot{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-top:10px;padding-top:10px;border-top:1px dashed var(--border);font-size:12.5px;color:var(--muted)}
.card-actions{margin-left:auto;display:inline-flex;align-items:center;gap:6px}
.ack-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;flex:1 1 260px}
.ack-row label{display:inline-flex;gap:6px;align-items:center;cursor:pointer;color:var(--ink)}
.ack-row input[type="text"]{flex:1 1 160px;min-width:140px;font-size:12.5px;padding:4px 8px}
.block-section{margin-top:26px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px}
.block-section h2{margin:0 0 10px;font-size:17px}
pre.codebox{margin:8px 0 0;background:var(--surface-alt);border:1px solid var(--border);border-radius:8px;padding:12px;font-family:var(--mono);font-size:12px;overflow-x:auto;white-space:pre;max-height:360px}
.clues li{margin-bottom:8px;font-size:14px}
.export-bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-top:20px;padding:12px 14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);font-size:13px}
.status-msg{font-size:12.5px;color:var(--ok);margin-left:6px}
.empty{text-align:center;padding:36px 12px;color:var(--muted);background:var(--surface);border:1px dashed var(--border);border-radius:var(--radius)}
.sr-fallback{width:100%;height:72px;font-family:var(--mono);font-size:12px;margin-top:8px}
footer{margin-top:28px;font-size:12px;color:var(--muted);text-align:center}
@media print{.toolbar,.export-bar,.copy-btn,.ack-row button{display:none!important}body{background:#fff;color:#000}.wrap{max-width:none;padding:0}.card{break-inside:avoid;border-color:#ccc}}
`;

const STATIC_JS = `
(function () {
  var dataEl = document.getElementById('bear-report-data');
  var root = document.getElementById('app');
  if (!dataEl || !root) return;
  var model;
  try { model = JSON.parse(dataEl.textContent || '{}'); }
  catch (e) { root.textContent = '无法解析报告数据。'; return; }

  var filter = 'all';
  var query = '';
  var ackMap = {};

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'checked' || k === 'disabled') node[k] = Boolean(v);
        else if (k === 'value') node.value = String(v);
        else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (var j = 0; j < children.length; j++) {
        var c = children[j];
        if (c === null || c === undefined || c === false) continue;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      }
    }
    return node;
  }

  function safeLink(url, label) {
    if (!url || typeof url !== 'string' || url.indexOf('https://') !== 0) return null;
    try {
      var u = new URL(url);
      if (u.protocol !== 'https:' || u.username || u.password) return null;
      return el('a', { href: u.href, target: '_blank', rel: 'noopener noreferrer', text: label });
    } catch (e) { return null; }
  }

  function copyText(text, host, msgEl) {
    var okMsg = '已复制';
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(function () {
        msgEl.textContent = okMsg;
      }).catch(function () { fallbackCopy(text, host, msgEl); });
    } else {
      fallbackCopy(text, host, msgEl);
    }
  }

  function fallbackCopy(text, host, msgEl) {
    var existing = host.querySelector('.sr-fallback');
    if (existing) existing.remove();
    var ta = el('textarea', { className: 'sr-fallback', readonly: 'readonly' });
    ta.value = text;
    host.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      var done = document.execCommand && document.execCommand('copy');
      msgEl.textContent = done ? '已复制' : '请按 Ctrl/Cmd+C 复制下方文本框';
    } catch (e) {
      msgEl.textContent = '请按 Ctrl/Cmd+C 复制下方文本框';
    }
  }

  function badgeClass(bucket, hardGate, status) {
    if (hardGate || status === 'retracted' || status === 'fabricated_doi' || status === 'claim_mismatch') return 'bad';
    if (bucket === 'passed') return 'ok';
    return 'warn';
  }

  function cardTone(bucket, hardGate, status) {
    if (hardGate || status === 'retracted' || status === 'fabricated_doi' || status === 'claim_mismatch') return 'is-bad';
    if (bucket === 'passed') return 'is-ok';
    return 'is-warn';
  }

  function exportAdjudications(msgEl) {
    var lines = [];
    var items = model.items || [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var rec = ackMap[it.anchor_sha256];
      if (!rec || !rec.checked || !it.waivable) continue;
      lines.push(JSON.stringify({
        schema: 'crosscheck.adjudication.v1',
        kind: model.kind,
        anchor_sha256: it.anchor_sha256,
        source_sha256: model.source_sha256 || null,
        machine_status: model.kind === 'batch_citations' ? it.status : it.decision,
        action: 'human_checked',
        actor_kind: 'human_declared',
        note: (rec.note || '').trim(),
        created_at: new Date().toISOString()
      }));
    }
    if (!lines.length) {
      msgEl.textContent = '请先勾选至少一条可复核项';
      return;
    }
    var blob = new Blob([lines.join('\\n') + '\\n'], { type: 'application/x-ndjson;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = el('a', { href: url, download: 'crosscheck-adjudications.jsonl' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    msgEl.textContent = '已导出 ' + lines.length + ' 条人工复核草稿（非机器核验）';
  }

  function matchesFilter(it) {
    if (filter !== 'all' && it.filter_bucket !== filter) return false;
    if (!query) return true;
    var q = query.toLowerCase();
    var hay = model.kind === 'batch_citations'
      ? [it.key, it.status_label, it.reason, it.citing_sentence, it.claimed && it.claimed.title, it.canonical && it.canonical.title, it.canonical && it.canonical.doi].join(' ').toLowerCase()
      : [it.original, it.revision, it.reason, it.decision_label, it.gate_id].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  function renderAckRow(it) {
    if (it.filter_bucket === 'passed') return null;
    if (!it.waivable) {
      return el('div', { className: 'ack-row' }, [
        el('span', { className: 'badge bad', text: it.non_waivable_reason || '不可豁免' })
      ]);
    }
    var cur = ackMap[it.anchor_sha256] || { checked: false, note: '' };
    var noteInput = el('input', {
      type: 'text',
      placeholder: '可选：人工复核备注（仅导出草稿）',
      value: cur.note,
      onInput: function (e) {
        ackMap[it.anchor_sha256] = { checked: Boolean((ackMap[it.anchor_sha256] || {}).checked), note: e.target.value };
      }
    });
    var chk = el('input', {
      type: 'checkbox',
      checked: cur.checked,
      onChange: function (e) {
        ackMap[it.anchor_sha256] = { checked: e.target.checked, note: noteInput.value };
        updateAckCount();
      }
    });
    return el('div', { className: 'ack-row' }, [
      el('label', null, [chk, '标记人工已阅（不改机器结论）']),
      noteInput
    ]);
  }

  function renderSentenceCard(it) {
    var msgEl = el('span', { className: 'status-msg' });
    var head = el('div', { className: 'card-head' }, [
      el('span', { className: 'idx', text: '#' + it.index + (it.line_start ? ' · L' + it.line_start + (it.line_end && it.line_end !== it.line_start ? '-L' + it.line_end : '') : '') }),
      el('span', { className: 'badge ' + badgeClass(it.filter_bucket, it.hard_gate, ''), text: it.decision_label }),
      it.hard_gate ? el('span', { className: 'badge bad', text: '硬门禁拦截' + (it.gate_id ? ' · ' + it.gate_id : '') }) : null
    ]);
    var cols = el('div', { className: 'cols' }, [
      el('div', { className: 'box' }, [el('div', { className: 'box-label', text: '原句' }), it.original]),
      el('div', { className: 'box' }, [
        el('div', { className: 'box-label', text: it.decision === 'unverified' ? '机器判定' : '建议改写' }),
        it.decision === 'unverified' ? '暂未通过核实，建议人工复核原论文或补充证据。' : (it.revision || it.original)
      ])
    ]);
    var card = el('article', { className: 'card ' + cardTone(it.filter_bucket, it.hard_gate, '') }, [head, cols]);
    if (it.reason) card.appendChild(el('div', { className: 'reason', text: '说明：' + it.reason }));
    if (it.evidence && it.evidence.length) {
      var details = el('details', null, [
        el('summary', { text: '展开原文摘录依据（' + it.evidence.length + ' 条）' })
      ]);
      var evList = el('div', { className: 'ev-list' });
      for (var i = 0; i < it.evidence.length; i++) {
        var ev = it.evidence[i];
        var meta = el('div', { className: 'ev-meta' }, [
          '出处 ' + ev.index + (ev.page ? ' · 第 ' + ev.page + ' 页' : '') + ' · ' + (ev.scope === 'abstract_only' ? '仅摘要' : '全文') + (ev.section ? ' · ' + ev.section : '') + ' ',
          safeLink(ev.url, '查看原文')
        ]);
        evList.appendChild(el('div', { className: 'ev-item' }, [meta, ev.quote ? el('p', { className: 'ev-quote', text: ev.quote }) : null]));
      }
      details.appendChild(evList);
      card.appendChild(details);
    }
    var foot = el('div', { className: 'card-foot' }, [
      renderAckRow(it),
      el('div', { className: 'card-actions' }, [
        it.decision !== 'unverified' && el('button', {
          type: 'button', className: 'copy-btn', text: '复制改写',
          onClick: function () { copyText(it.revision || it.original, card, msgEl); }
        }),
        msgEl
      ])
    ]);
    card.appendChild(foot);
    return card;
  }

  function renderBatchCard(it) {
    var msgEl = el('span', { className: 'status-msg' });
    var head = el('div', { className: 'card-head' }, [
      el('span', { className: 'idx', text: '#' + it.index + ' · ' + it.key }),
      el('span', { className: 'badge ' + badgeClass(it.filter_bucket, false, it.status), text: it.status_label }),
      it.doi_completed ? el('span', { className: 'badge ok', text: '已补齐 DOI' }) : null,
      it.unchecked_reason ? el('span', { className: 'badge muted', text: it.unchecked_reason }) : null
    ]);
    var card = el('article', { className: 'card ' + cardTone(it.filter_bucket, false, it.status) }, [head]);
    var titleText = (it.canonical && it.canonical.title) || (it.claimed && it.claimed.title) || '';
    if (titleText) card.appendChild(el('div', { className: 'reason', text: titleText }));
    var infoParts = [];
    if (it.canonical) {
      if (it.canonical.authors && it.canonical.authors.length) infoParts.push(it.canonical.authors.join(', '));
      if (it.canonical.venue) infoParts.push(it.canonical.venue);
      if (it.canonical.year) infoParts.push(String(it.canonical.year));
      if (it.canonical.doi) infoParts.push('DOI: ' + it.canonical.doi);
    }
    if (infoParts.length) {
      var metaRow = el('div', { className: 'ev-meta' }, [infoParts.join(' · ') + ' ', it.canonical && safeLink(it.canonical.url, '官方记录')]);
      card.appendChild(metaRow);
    }
    if (it.reason) card.appendChild(el('div', { className: 'reason', text: '核验说明：' + it.reason }));
    if (it.citing_sentence) {
      card.appendChild(el('div', { className: 'box' }, [el('div', { className: 'box-label', text: '正文引述句' }), it.citing_sentence]));
    }
    var foot = el('div', { className: 'card-foot' }, [
      renderAckRow(it),
      el('div', { className: 'card-actions' }, [
        it.canonical && it.canonical.doi && el('button', {
          type: 'button', className: 'copy-btn', text: '复制 DOI',
          onClick: function () { copyText(it.canonical.doi, card, msgEl); }
        }),
        msgEl
      ])
    ]);
    card.appendChild(foot);
    return card;
  }

  var ackCountEl = el('span', { text: '当前已勾选 0 条草稿' });
  function updateAckCount() {
    var count = 0;
    var keys = Object.keys(ackMap);
    for (var i = 0; i < keys.length; i++) if (ackMap[keys[i]].checked) count++;
    ackCountEl.textContent = '当前已勾选 ' + count + ' 条人工复核草稿（不改变机器计数）';
  }

  var listEl = el('div', { className: 'list' });
  function renderList() {
    listEl.textContent = '';
    var items = model.items || [];
    var shown = 0;
    for (var i = 0; i < items.length; i++) {
      if (!matchesFilter(items[i])) continue;
      shown++;
      listEl.appendChild(model.kind === 'batch_citations' ? renderBatchCard(items[i]) : renderSentenceCard(items[i]));
    }
    if (!shown) listEl.appendChild(el('div', { className: 'empty', text: '当前筛选条件下没有匹配条目。' }));
  }

  function render() {
    root.textContent = '';
    var s = model.summary || {};
    var kpis = model.kind === 'batch_citations'
      ? [
          ['检出总数', s.detected_total || s.total || 0, ''],
          ['本报告已核', s.total || 0, ''],
          ['已核验', s.verified || 0, 'is-ok'],
          ['发现问题', s.issues || 0, (s.issues || 0) > 0 ? 'is-bad' : ''],
          ['待核实', s.unverified || 0, (s.unverified || 0) > 0 ? 'is-warn' : ''],
          ['撤稿 / 编造', (s.retracted || 0) + (s.fabricated_doi || 0), ((s.retracted || 0) + (s.fabricated_doi || 0)) > 0 ? 'is-bad' : '']
        ]
      : [
          ['核对句数', s.total || 0, ''],
          ['可保留', s.keep || 0, 'is-ok'],
          ['建议改写', s.revise || 0, (s.revise || 0) > 0 ? 'is-warn' : ''],
          ['待核实', s.unverified || 0, (s.unverified || 0) > 0 ? 'is-warn' : ''],
          ['硬门禁拦截', s.hard_gates || 0, (s.hard_gates || 0) > 0 ? 'is-bad' : '']
        ];

    var kpiGrid = el('section', { className: 'kpis' }, kpis.map(function (k) {
      return el('div', { className: 'kpi ' + k[2] }, [el('div', { className: 'label', text: k[0] }), el('div', { className: 'val', text: String(k[1]) })]);
    }));
    root.appendChild(kpiGrid);

    if (model.partial && model.partial_note) {
      root.appendChild(el('div', { className: 'banner-partial', role: 'alert', text: '注意：' + model.partial_note }));
    }

    if (model.kind === 'batch_citations' && s.claim_check_coverage) {
      var cov = s.claim_check_coverage;
      root.appendChild(el('div', {
        className: 'cov-note',
        text: '正文引述核查覆盖度：含引文句 ' + cov.cited_sentences_total + ' 句（单引句核查 ' + cov.sole_citation_sentences_checked + ' 句 · 多引/歧义句跳过 ' + cov.skipped_multi_citation_sentences + ' 句）；已对照摘要核查 ' + cov.entries_checked_against_abstract + ' 篇 · 缺摘要未核查 ' + cov.entries_skipped_no_abstract + ' 篇。'
      }));
    }

    var filterDefs = [
      ['all', '全部 (' + (model.items || []).length + ')'],
      ['issue', '需优先处理'],
      ['unverified', '待核实'],
      ['passed', '已通过']
    ];
    var filterBar = el('div', { className: 'filters' });
    var buttons = [];
    filterDefs.forEach(function (def) {
      var b = el('button', {
        type: 'button',
        className: def[0] === filter ? 'active' : '',
        text: def[1],
        onClick: function () {
          filter = def[0];
          for (var i = 0; i < buttons.length; i++) buttons[i].node.className = buttons[i].id === filter ? 'active' : '';
          renderList();
        }
      });
      buttons.push({ id: def[0], node: b });
      filterBar.appendChild(b);
    });
    var searchInput = el('input', {
      type: 'search',
      placeholder: '搜索句文、题录、DOI 或说明…',
      onInput: function (e) { query = (e.target.value || '').trim(); renderList(); }
    });
    root.appendChild(el('div', { className: 'toolbar' }, [filterBar, searchInput]));
    root.appendChild(listEl);
    renderList();

    var exportMsg = el('span', { className: 'status-msg' });
    root.appendChild(el('div', { className: 'export-bar' }, [
      ackCountEl,
      el('div', null, [
        el('button', { type: 'button', className: 'primary', text: '导出人工复核记录 (.jsonl)', onClick: function () { exportAdjudications(exportMsg); } }),
        exportMsg
      ])
    ]));

    if (model.completed_references) {
      var refMsg = el('span', { className: 'status-msg' });
      var refSec = el('section', { className: 'block-section' }, [
        el('h2', { text: '补齐 DOI 后的规范参考文献列表' }),
        el('button', { type: 'button', className: 'copy-btn', text: '复制全部', onClick: function () { copyText(model.completed_references, refSec, refMsg); } }),
        refMsg,
        el('pre', { className: 'codebox', text: model.completed_references })
      ]);
      root.appendChild(refSec);
    }

    if (model.corrected_bibtex) {
      var bibMsg = el('span', { className: 'status-msg' });
      var bibSec = el('section', { className: 'block-section' }, [
        el('h2', { text: '修正后的 BibTeX' }),
        el('button', { type: 'button', className: 'copy-btn', text: '复制全部 BibTeX', onClick: function () { copyText(model.corrected_bibtex, bibSec, bibMsg); } }),
        bibMsg,
        el('pre', { className: 'codebox', text: model.corrected_bibtex })
      ]);
      root.appendChild(bibSec);
    }

    if (model.related_clues && model.related_clues.length) {
      var ul = el('ul', { className: 'clues' });
      model.related_clues.forEach(function (c) {
        ul.appendChild(el('li', null, [
          el('strong', { text: '[' + c.kind_label + '] ' }),
          safeLink(c.url, c.title) || el('span', { text: c.title }),
          c.year ? '（' + c.year + '）' : '',
          c.note ? '：' + c.note : ''
        ]));
      });
      root.appendChild(el('section', { className: 'block-section' }, [el('h2', { text: '可能遗漏的关键文献 / 反方线索' }), ul]));
    }
  }

  render();
})();
`;

export function renderInteractiveHtmlReport(payload = {}) {
  const model = buildReportViewModel(payload);
  const jsonText = escapeJsonForScript(model);
  const cssHash = cspSha256(STATIC_CSS);
  const jsHash = cspSha256(STATIC_JS);
  const csp = `default-src 'none'; script-src '${jsHash}'; style-src '${cssHash}'; img-src data:; base-uri 'none'; form-action 'none'`;
  const sourceBadge = model.source_file ? `<span>来源文件 <code>${escapeHtmlText(model.source_file)}</code></span>` : '';
  const shaBadge = model.source_sha256 ? `<span>SHA-256 <code>${escapeHtmlText(model.source_sha256.slice(0, 16))}…</code></span>` : '';
  const gateBadge = model.workflow_gates
    ? `<span>门禁状态 <code>${escapeHtmlText(model.workflow_gates.mode)} · ${model.workflow_gates.passed ? 'passed' : 'attention'}</code></span>`
    : '';
  const partialSsr = model.partial && model.partial_note
    ? `<div class="banner-partial" role="alert">注意：${escapeHtmlText(model.partial_note)}</div>`
    : '';

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`,
    `<title>${escapeHtmlText(model.title)}</title>`,
    `<style>${STATIC_CSS}</style>`,
    '</head>',
    '<body>',
    '<div class="wrap">',
    '<header class="top">',
    '<div class="eyebrow">Bear CrossCheck · Offline Interactive Audit Report</div>',
    `<h1>${escapeHtmlText(model.title)}</h1>`,
    `<div class="meta">${sourceBadge}${shaBadge}${gateBadge}<span>生成时间 ${escapeHtmlText(model.generated_at)}</span><span>条目总数 ${escapeHtmlText(model.summary.total)}</span></div>`,
    '</header>',
    `<noscript>${partialSsr}<div class="cov-note">当前环境未启用 JavaScript；请开启脚本以使用筛选、搜索、证据展开与人工复核草稿导出。本报告包含 ${escapeHtmlText(model.summary.total)} 条核验结果。</div></noscript>`,
    '<main id="app"></main>',
    '<footer>单文件零外链离线核稿报告 · 机器结论与人工复核标记严格分离 · 正式写作请复核原论文与统计口径</footer>',
    '</div>',
    `<script id="bear-report-data" type="application/json">${jsonText}</script>`,
    `<script>${STATIC_JS}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

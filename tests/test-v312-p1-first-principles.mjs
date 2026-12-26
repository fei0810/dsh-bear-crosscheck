/**
 * @fileoverview v3.12.0 第一性原理与奥卡姆剃刀 P1 全闭环回归测试：
 *   1. P1-1: 多文件 LaTeX 工程受控展开（嵌套 \input / \include、忽略 % 注释行、防环路死循环、防 report_path 覆盖子章节）
 *            + 无 .bib 的 arXiv 风格 .bbl（含无 DOI \bibitem 自动验真补齐 DOI）跨章节张冠李戴与未定义键联审；
 *   2. P1-2: 免 Zotero .bib 裸本地 PDF 文件夹首 2 页惰性嗅探（DOI + 摘要词检索 + 出版社机器文件名提炼标题 + 保留人类可读文件名）
 *            + bear_read({ doi, url: "https://doi.org/..." }) 自动回捞本地闭源全文 PDF；
 *   3. P1-3: 工作区长节 chunk_index 逐句核稿输出源文件 source_sha256、全文件绝对 char_start/end 与 1-based line_start/end 及文件级 unified_diff
 *            + 默认 gap_or_deep 策略下纯中文检索开放英文库零命中自动单次桥接玻尔检索（英文检索仍 0 静默扣费）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { resetBohrState, searchBohr } from '../src/search/bohr-search.mjs';

function buildTestPdf(pages = []) {
  const objects = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  const esc = s => String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  for (let i = 0; i < pages.length; i++) {
    const pageId = 4 + i * 2;
    const contentId = pageId + 1;
    const lines = String(pages[i]).split('\n');
    const ops = ['BT', '/F1 12 Tf', '72 720 Td', '16 TL'];
    for (let j = 0; j < lines.length; j++) {
      ops.push(`${j === 0 ? '' : 'T* '}(${esc(lines[j])}) Tj`.trim());
    }
    ops.push('ET');
    const stream = ops.join('\n');
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`);
    objects.push(`${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (const obj of objects) {
    offsets.push(cursor);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    cursor += buf.length;
  }
  const xrefStart = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(''), 'utf8'));
  return Buffer.concat(chunks);
}

test('[v3.12 P1-1] 多文件 LaTeX \\input/\\include 展开、环路/注释防护、子章节禁覆盖与 arXiv .bbl 无 DOI 补链联审', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'bear-v312-latex-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-v312-state1-'));
  try {
    await mkdir(join(ws, 'sections'), { recursive: true });
    await writeFile(join(ws, 'main.tex'), [
      '\\documentclass{article}',
      '\\begin{document}',
      '% \\input{sections/deprecated_draft}',
      '\\input{sections/intro}',
      '\\include{sections/discussion.tex}',
      '\\bibliography{main}',
      '\\end{document}',
    ].join('\n'), 'utf8');

    // deprecated_draft contains a bogus cite that MUST be ignored because its \input is commented out!
    await writeFile(join(ws, 'sections', 'deprecated_draft.tex'), 'Old draft \\cite{commented_ghost2099}.', 'utf8');

    // intro includes discussion recursively to test cycle prevention, and cites he2016deep + horby2020hcq
    await writeFile(join(ws, 'sections', 'intro.tex'), [
      '\\section{Introduction}',
      '\\input{sections/intro}', // self-cycle must be safely skipped!
      'Deep residual networks eased training of ultra-deep visual models \\cite{he2016deep}.',
      'Randomized clinical trials demonstrated that hydroxychloroquine significantly reduced 28-day mortality in hospitalized Covid-19 \\cite{horby2020hcq}.',
    ].join('\n'), 'utf8');

    await writeFile(join(ws, 'sections', 'discussion.tex'), [
      '\\section{Discussion}',
      'Remaining questions are discussed in \\cite{missing_future_ref2026}.',
    ].join('\n'), 'utf8');

    // No main.bib exists! Only compiled arXiv-style main.bbl (with 1 ID-less \bibitem and 1 DOI \bibitem)
    await writeFile(join(ws, 'main.bbl'), [
      '\\begin{thebibliography}{10}',
      '\\bibitem[He et~al.(2016)]{he2016deep}',
      'Kaiming He, Xiangyu Zhang, Shaoqing Ren, and Jian Sun.',
      '\\newblock Deep residual learning for image recognition.',
      '\\newblock In \\emph{Proceedings of CVPR}, pages 770--778, 2016.',
      '',
      '\\bibitem[Horby et~al.(2020)]{horby2020hcq}',
      'Peter Horby et~al.',
      '\\newblock Effect of hydroxychloroquine in hospitalized patients with Covid-19.',
      '\\newblock \\emph{New England Journal of Medicine}, 2020. doi: 10.1056/nejmoa2022926.',
      '\\end{thebibliography}',
    ].join('\n'), 'utf8');

    const rt = createCrossCheckRuntime({
      stateDir,
      rawConfig: { storage: { workspace_roots: [ws] } },
      federatedSearch: async params => {
        const q = String(params.query || '');
        if (/10\.1056\/nejmoa2022926/i.test(q)) {
          return {
            ok: true, status: 'completed', transport_status: 'completed', results: [{
              title: 'Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19',
              authors: ['Peter Horby'],
              year: 2020,
              venue: 'New England Journal of Medicine',
              identifiers: { doi: '10.1056/nejmoa2022926' },
              publication_status: 'peer_reviewed',
              citable: true,
              summary: 'Among patients hospitalized with Covid-19, those who received hydroxychloroquine did not have a lower incidence of death at 28 days than those who received usual care.',
            }],
          };
        }
        if (/Deep residual learning for image recognition/i.test(q)) {
          return {
            ok: true, status: 'completed', transport_status: 'completed', results: [{
              title: 'Deep Residual Learning for Image Recognition',
              authors: ['Kaiming He', 'Xiangyu Zhang', 'Shaoqing Ren', 'Jian Sun'],
              year: 2016,
              venue: '2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR)',
              identifiers: { doi: '10.1109/cvpr.2016.90' },
              publication_status: 'peer_reviewed',
              citable: true,
              summary: 'We present a residual learning framework to ease the training of networks that are substantially deeper than those used previously.',
            }],
          };
        }
        return { ok: true, status: 'empty', transport_status: 'completed', results: [] };
      },
    });

    // Attempting to overwrite an included child chapter via report_path MUST be refused!
    const blockedOverwrite = await rt.review({
      file_path: 'main.tex',
      audit_mode: 'batch_citations',
      report_path: 'sections/intro.tex',
    });
    assert.equal(blockedOverwrite.report_artifacts?.ok, false, 'report_path must not overwrite any \\input child chapter');

    const auditRes = await rt.review({
      file_path: 'main.tex',
      audit_mode: 'batch_citations',
      report_path: 'reports/audit.md',
    });
    assert.equal(auditRes.ok, true);
    assert.deepEqual(auditRes.expanded_tex_files, ['sections/intro.tex', 'sections/discussion.tex']);
    assert.deepEqual(auditRes.linked_bib_files, ['main.bbl']);
    assert.equal(auditRes.summary.total, 3, 'commented_ghost2099 must not be expanded');
    assert.equal(auditRes.summary.verified, 1, 'he2016deep in .bbl must verify and auto-complete DOI');
    assert.equal(auditRes.summary.doi_completed, 1);
    assert.equal(auditRes.summary.claim_mismatch, 1, 'horby2020hcq cited in sections/intro.tex must trigger claim_mismatch');
    assert.equal(auditRes.summary.unverified, 1);
    assert.equal(auditRes.summary.unchecked?.unresolved_key, 1, 'missing_future_ref2026 in sections/discussion.tex must be caught');

    const mdReport = await readFile(join(ws, 'reports', 'audit.md'), 'utf8');
    assert.ok(mdReport.includes('sections/intro.tex'));
    assert.ok(mdReport.includes('main.bbl'));
  } finally {
    await rm(ws, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[v3.12 P1-2] 免 Zotero .bib 裸 PDF 文件夹首 2 页嗅探（DOI + 机器文件名提炼标题 + 摘要词检索）与 doi.org 闭源全文自动本地回捞', async () => {
  const work = await mkdtemp(join(tmpdir(), 'bear-v312-pdf-'));
  const pdfDir = join(work, 'papers');
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-v312-state2-'));
  await mkdir(pdfDir, { recursive: true });
  try {
    // Opaque publisher filename (s41586-024-07999-1.pdf) WITHOUT any .bib file!
    await writeFile(join(pdfDir, 's41586-024-07999-1.pdf'), buildTestPdf([
      'Nature\nFerroptosis Suppression Attenuates Hepatic Stellate Activation in Fibrosis\nhttps://doi.org/10.1038/s41586-024-07999-1\nIn 64 cirrhotic biopsies, GPX4 restoration reduced collagen deposition by 41.5% (P = 0.002).\nReferences\n1. Unrelated citation 10.1016/j.cell.2019.01.001',
      'Page 2 Subgroup Table\nPortal hypertension subgroup (n = 28) showed a 38.2% reduction versus vehicle control (n = 36).',
    ]));

    let externalReaderCalled = 0;
    const rt = createCrossCheckRuntime({
      stateDir,
      rawConfig: {
        retrieval: {
          tier: 'keyless',
          local_library: { enabled: true, dirs: [pdfDir], max_files: 50 },
        },
      },
      externalReader: {
        readOpenAccess: async () => {
          externalReaderCalled += 1;
          return { ok: false, status: 'unavailable', passages: [], evidence_cards: [], degradations: [] };
        },
        dispose() {},
      },
    });

    // 1. Immediate topic search on unread bare PDF hits page-1 text, extracts clean title & pre-References DOI!
    const sr = await rt.search({ query: 'Ferroptosis GPX4 collagen hepatic', scope: 'local' }, { ownerId: 'pdf-u' });
    assert.equal(sr.results.length, 1);
    assert.equal(sr.results[0].identifiers?.doi, '10.1038/s41586-024-07999-1');
    assert.equal(sr.results[0].title, 'Ferroptosis Suppression Attenuates Hepatic Stellate Activation in Fibrosis');

    // 2. Calling bear_read with BOTH doi and url="https://doi.org/..." (standard search->read LLM flow) routes to local full-text PDF!
    const rd = await rt.read({
      doi: '10.1038/s41586-024-07999-1',
      url: 'https://doi.org/10.1038/s41586-024-07999-1',
      query: 'Portal hypertension subgroup 38.2%',
    }, { ownerId: 'pdf-u' });
    assert.equal(rd.ok, true);
    assert.equal(externalReaderCalled, 0, 'closed-access paper present in local folder must bypass external paywall fetch');
    assert.equal(rd.source.origin, 'local_project');
    assert.equal(rd.evidence_cards[0].open_url, 'https://doi.org/10.1038/s41586-024-07999-1#page=2');
    assert.ok(rd.evidence_cards[0].quote.includes('38.2%'));
  } finally {
    await rm(work, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[v3.12 P1-3] 长文件 chunk_index 逐句核稿源文件绝对行号锚点 + 纯中文零命中自动单次桥接玻尔检索', async () => {
  resetBohrState();
  const ws = await mkdtemp(join(tmpdir(), 'bear-v312-anchor-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-v312-state3-'));
  let bohrPosts = 0;
  const bohrSrv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST') {
        bohrPosts += 1;
        res.end(JSON.stringify({ code: 0, data: { task_id: 'cn-gap-1', status: 'done', items: [{
          title: 'Ferroptosis Mechanisms in Liver Fibrosis',
          doi: '10.1038/s41575-024-00912-3',
          year: 2024,
          journal: 'Nature Reviews Gastroenterology',
          abstract: 'Comprehensive review of GPX4-mediated ferroptosis in hepatic stellate cells (n = 140).',
          selectScore: 95,
        }] } }));
      } else {
        res.end(JSON.stringify({ code: 0, data: { task_id: 'cn-gap-1', status: 'done', items: [] } }));
      }
    });
  });
  await new Promise(r => bohrSrv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${bohrSrv.address().port}`;

  try {
    // Part A: Multi-chunk file_path sentence review returns exact file-level line_start/end, source_sha256, and unified_diff
    const lines = [
      '# Clinical Results',
      '',
      ...Array.from({ length: 7 }, (_, i) => `Background statement number ${i + 1} establishes baseline context.`),
      '',
      'Treatment reduced collagen deposition by 85.0% in biopsies.',
      'Follow-up monitoring lasted twelve weeks.',
    ];
    await writeFile(join(ws, 'results.md'), lines.join('\n'), 'utf8');

    const rt = createCrossCheckRuntime({
      stateDir,
      rawConfig: {
        storage: { workspace_roots: [ws] },
        retrieval: {
          tier: 'paid',
          bohr: { policy: 'gap_or_deep', transport: 'http', base_url: baseUrl, poll_interval_ms: 50, timeout_ms: 2000 },
        },
      },
      resolveCredential: id => (id === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-cn-bridge' : ''),
      federatedSearch: async (params, opts) => {
        if (!opts.providers.includes('bohr_paid')) {
          return { ok: true, status: 'empty', transport_status: 'empty', query: params.query, results: [], providers_queried: ['openalex'], diagnostics: [] };
        }
        const b = await searchBohr(params.query, { apiKey: opts.bohrApiKey, ...opts.bohr, runScope: opts.runScope, stateRoot: opts.stateRoot });
        return { ok: true, status: 'completed', transport_status: 'completed', query: params.query, results: b.hits ?? [], providers_queried: ['bohr_paid'], diagnostics: [] };
      },
      externalReader: {
        readOpenAccess: async () => ({
          ok: true,
          status: 'ready',
          source: { title: 'Fibrosis Trial', doi: '10.1038/s41586-024-07999-1', url: 'https://doi.org/10.1038/s41586-024-07999-1', document_url: 'https://doi.org/10.1038/s41586-024-07999-1', extraction: 'html', read_scope: 'full_text' },
          passages: [{ text: 'Treatment reduced collagen deposition by 41.5% in biopsies. Follow-up monitoring lasted twelve weeks.', start: 0, end: 101, section: 'Results' }],
          anchors: [], candidates: [], next: null, cache: { hit: false }, degradations: [],
          evidence_cards: [{
            open_url: 'https://doi.org/10.1038/s41586-024-07999-1',
            title: 'Fibrosis Trial',
            section: 'Results',
            read_scope: 'fulltext',
            char_start: 0,
            char_end: 101,
            quote: 'Treatment reduced collagen deposition by 41.5% in biopsies. Follow-up monitoring lasted twelve weeks.',
            context: { before: '', after: '' },
          }],
        }),
        dispose() {},
      },
    });

    const rd = await rt.read({ url: 'https://doi.org/10.1038/s41586-024-07999-1' }, { ownerId: 'anc-u' });
    const evId = rd.evidence_cards[0].evidence_id;

    // Review chunk 2 (lines 12–13 of results.md!)
    const rev = await rt.review({
      file_path: 'results.md',
      chunk_index: 2,
      sentences: [
        { original: 'Treatment reduced collagen deposition by 85.0% in biopsies.', text: 'Treatment reduced collagen deposition by 41.5% in biopsies.', excerpts: [evId] },
        { original: 'Follow-up monitoring lasted twelve weeks.', text: 'Follow-up monitoring lasted twelve weeks.', excerpts: [evId] },
      ],
    }, { ownerId: 'anc-u' });

    assert.equal(rev.ok, true);
    assert.match(rev.source_sha256, /^[0-9a-f]{64}$/);
    assert.equal(rev.items[0].line_start, 11, 'chunk 2 sentence 1 must map back to line 11 of full file');
    assert.equal(rev.items[0].line_end, 11);
    assert.equal(rev.items[1].line_start, 12);
    assert.equal(lines.join('\n').slice(rev.items[0].file_char_start, rev.items[0].file_char_end), 'Treatment reduced collagen deposition by 85.0% in biopsies.');
    assert.ok(rev.patch_preview?.unified_diff.includes('--- a/results.md'));
    assert.ok(rev.patch_preview?.unified_diff.includes('@@ -10,3 +10,3 @@'));

    // Part B: English zero-hit query does NOT silently spend Bohr quota, while Chinese zero-hit query auto-bridges once!
    const fakeAgent = { session: { deriveMessages: () => [{ role: 'user', content: 'turn cn' }] } };
    const enRes = await rt.search({ query: 'obscure english query zero hits' }, { ownerId: 'anc-u', callId: 'en1', agent: fakeAgent });
    assert.equal(bohrPosts, 0, 'English query under default gap_or_deep must emit 0 silent Bohr calls');
    assert.equal(enRes.session_context.suggest_advanced, true);

    const cnRes = await rt.search({ query: '铁死亡在肝纤维化中的调控机制' }, { ownerId: 'anc-u', callId: 'cn1', agent: fakeAgent });
    assert.equal(bohrPosts, 1, 'Chinese query with 0 open-source hits must auto-bridge to Bohrium once');
    assert.equal(cnRes.citable_hits, 1);
    assert.equal(cnRes.results[0].identifiers?.doi, '10.1038/s41575-024-00912-3');

    // Second Chinese zero-hit query in the SAME turn must respect 1-per-turn cap
    await rt.search({ query: '肝星状细胞自噬通路第二轮同回合查询' }, { ownerId: 'anc-u', callId: 'cn2', agent: fakeAgent });
    assert.equal(bohrPosts, 1, 'auto-bridge must strictly cap at 1 Bohr call per user turn');
  } finally {
    bohrSrv.close();
    await rm(ws, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

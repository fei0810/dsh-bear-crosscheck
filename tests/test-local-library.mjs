import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { fromEnvConfig } from '../plugin/config.mjs';
import { parseBibAttachmentPaths, splitLocalDirList } from '../plugin/local-paths.mjs';
import { presentHit, presentRead } from '../plugin/qa-presentation.mjs';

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

test('[LocalLibrary 3.7.0] Zotero .bib + 本地 PDF 检索、免联网 bear_read、bear_review 与符号链接越界防护', async () => {
  const work = await mkdtemp(join(tmpdir(), 'bear-local-lib-'));
  const libDir = join(work, 'pdfs');
  const outsideDir = await mkdtemp(join(tmpdir(), 'bear-local-outside-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-local-state-'));
  await mkdir(libDir, { recursive: true });

  const pdfPath = join(libDir, 'eaton2013-loading.pdf');
  const pdfBytes = buildTestPdf([
    'Eaton 2013 Total Protein Stain vs GAPDH in Mouse Brain Homogenates\nBeta-actin saturated above 30 ug/lane whereas total protein was linear 1-40 ug/lane (R2 = 0.996).',
    'Methods and Subgroup Controls\nEvery gel included n = 12 samples across 4 subgroups: control (n = 4), treated (n = 4), mock (n = 2), vehicle (n = 2). GAPDH linear range was only 5-15 ug/lane.',
  ]);
  await writeFile(pdfPath, pdfBytes);

  const outsidePdf = join(outsideDir, 'secret-outside.pdf');
  await writeFile(outsidePdf, buildTestPdf(['Outside confidential PDF should not be readable']));
  await symlink(outsidePdf, join(libDir, 'escape-link.pdf'));

  const bibPath = join(work, 'zotero-export.bib');
  await writeFile(bibPath, [
    '@article{eaton2013loading,',
    '  title = {Total Protein Analysis as a Reliable Loading Control for Quantitative Fluorescent Western Blotting},',
    '  author = {Eaton, Samantha L. and Roche, Sarah L. and Llavero Hurtado, Maica},',
    '  year = {2013},',
    '  journal = {PLOS ONE},',
    '  doi = {10.1371/journal.pone.0072457},',
    '  abstract = {Fluorescent western blotting in mouse brain homogenates (n = 12 samples across four groups) showed REVERT total protein stain remained linear across 1-40 ug/lane while beta-actin saturated above 30 ug/lane.},',
    `  file = {Eaton2013.pdf:${pdfPath}:application/pdf}`,
    '}',
  ].join('\n'));

  const { config: envCfg } = fromEnvConfig({
    BEAR_LOCAL_LIBRARY_DIRS: libDir,
    BEAR_ZOTERO_BIB: bibPath,
    BEAR_LOCAL_LIBRARY_MAX_FILES: '100',
  });
  assert.deepEqual(envCfg.retrieval.local_library.dirs, [libDir]);
  assert.equal(envCfg.retrieval.local_library.zotero_bib, bibPath);

  let externalCalled = 0;
  const rt = createCrossCheckRuntime({
    rawConfig: {
      retrieval: {
        tier: 'keyless',
        local_library: { enabled: true, dirs: [libDir], zotero_bib: bibPath, max_files: 100 },
      },
    },
    stateDir,
    federatedSearch: async params => {
      externalCalled += 1;
      return {
        ok: true,
        status: 'completed',
        transport_status: 'completed',
        query: params.query,
        results: [
          {
            hit_id: 'ext-dup',
            provider: 'crossref',
            title: 'Total Protein Analysis as a Reliable Loading Control',
            identifiers: { doi: '10.1371/journal.pone.0072457' },
            canonical_url: 'https://doi.org/10.1371/journal.pone.0072457',
            summary: 'External abstract duplicate of local Zotero paper.',
            citable: true,
            claim_scope: 'abstract',
          },
          {
            hit_id: 'ext-extra',
            provider: 'openalex',
            title: 'Independent Follow-up Study',
            identifiers: { doi: '10.1016/j.mce.2018.01.015' },
            canonical_url: 'https://doi.org/10.1016/j.mce.2018.01.015',
            summary: 'Kirshner & Gibbs 2018 confirmed linear range differences across rat brain regions.',
            citable: true,
            claim_scope: 'abstract',
          },
        ],
        providers_queried: ['crossref', 'openalex'],
        diagnostics: [],
      };
    },
  });

  try {
    // 1. Offline local-only search must NOT call external search & must ignore escaped symlink
    const localOnly = await rt.search({ query: 'total protein loading control brain homogenates', scope: 'local' }, { ownerId: 'u-loc' });
    assert.equal(externalCalled, 0, 'scope=local must stay 100% offline');
    assert.equal(localOnly.ok, true);
    assert.equal(localOnly.scope, 'local');
    assert.equal(localOnly.local_hits.length, 1);
    assert.equal(localOnly.results[0].identifiers.doi, '10.1371/journal.pone.0072457');
    const docId = localOnly.results[0].doc_id;
    assert.ok(docId && docId.startsWith('loc_'));

    // 2. Default search automatically runs hybrid & deduplicates DOI against local record first
    const hybrid = await rt.search({ query: 'total protein loading control' }, { ownerId: 'u-loc' });
    assert.equal(externalCalled, 1);
    assert.equal(hybrid.scope, 'hybrid');
    assert.equal(hybrid.results[0].provider, 'local_corpus');
    assert.equal(hybrid.results.filter(r => r.identifiers?.doi === '10.1371/journal.pone.0072457').length, 1, 'duplicate DOI must be deduped local-first');
    assert.ok(hybrid.results.some(r => r.identifiers?.doi === '10.1016/j.mce.2018.01.015'));

    // 3. Symlink path escaping configured dirs must be refused
    const escapedRead = await rt.read({ path: join(libDir, 'escape-link.pdf'), query: 'confidential' }, { ownerId: 'u-loc' });
    assert.equal(escapedRead.ok, false);

    // 4. Read local PDF by doc_id + query + qualifier_query -> full_text evidence cards & subgroup sample counts
    const readRes = await rt.read({
      doc_id: docId,
      query: 'total protein linear 1-40 ug/lane',
      qualifier_query: 'GAPDH linear range 5-15 subgroups control treated',
    }, { ownerId: 'u-loc' });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.source.extraction, 'pdf');
    assert.ok(readRes.evidence_cards.length >= 1);
    assert.equal(readRes.design_coverage.has_sample_counts, true);

    // 5. Read by local DOI auto-resolves to local PDF when local_library is configured (no external network call needed)
    const doiRead = await rt.read({
      doi: '10.1371/journal.pone.0072457',
      pages: [2],
      query: 'GAPDH linear range 5-15',
    }, { ownerId: 'u-loc' });
    assert.equal(doiRead.ok, true);
    assert.equal(doiRead.passages[0].pdf_page, 2);

    // 6. Grounded draft review using local PDF evidence cards
    const draft = 'Eaton et al. (2013) found total protein stayed linear across 1-40 ug/lane while GAPDH linear range was 5-15 ug/lane across n = 12 samples.';
    const rev = await rt.review({
      draft,
      done: true,
      sentences: [{
        text: draft,
        excerpts: readRes.evidence_cards.slice(0, 2).map(c => c.evidence_id).filter(Boolean),
      }],
    }, { ownerId: 'u-loc' });
    assert.equal(rev.ok, true);
    assert.equal(rev.items[0].decision, 'keep');
  } finally {
    await rt.dispose();
    await rm(work, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[LocalLibrary 3.7.0 安全与无DOI] 越界附件拦截、attachment_roots 放行、跨目录重名不混用、无 DOI 核稿与跨平台路径', async () => {
  // 1. Cross-platform dir & BibTeX attachment splitting
  assert.deepEqual(splitLocalDirList('/a:/b'), ['/a', '/b']);
  assert.deepEqual(splitLocalDirList('C:\\Users\\alice\\Papers,D:/Papers'), ['C:\\Users\\alice\\Papers', 'D:/Papers']);
  assert.deepEqual(splitLocalDirList('C:\\a:D:\\b'), ['C:\\a', 'D:\\b']);
  assert.deepEqual(
    parseBibAttachmentPaths('Paper.pdf:C\\:\\Users\\alice\\Paper.pdf:application/pdf;Net.pdf:\\\\server\\share\\Net.pdf:application/pdf', '/bib'),
    ['C:\\Users\\alice\\Paper.pdf', '\\\\server\\share\\Net.pdf'],
  );

  const work = await mkdtemp(join(tmpdir(), 'bear-loc-sec-'));
  const libDir = join(work, 'dirs');
  const zoteroStorage = join(work, 'zotero-storage');
  const outDir = join(work, 'out-of-root');
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-loc-state2-'));
  await mkdir(libDir, { recursive: true });
  await mkdir(zoteroStorage, { recursive: true });
  await mkdir(outDir, { recursive: true });

  // No-DOI local PDF in libDir, plus same-named PDFs in outDir and zoteroStorage
  await writeFile(join(libDir, 'shared.pdf'), buildTestPdf([
    'Local Manuscript Without DOI Page 1\nCellular ATP rose by 24% under normoxic saline control conditions.',
    'Page 2 Details\nMitochondrial membrane potential remained stable across all 8 replicates.',
  ]));
  await writeFile(join(outDir, 'secret-outside.pdf'), buildTestPdf(['Top secret outside file']));
  await writeFile(join(zoteroStorage, 'ext-zotero.pdf'), buildTestPdf(['Zotero storage external attachment study on autophagy flux.']));
  // Out-of-root entry pointing to shared.pdf name must NOT misattribute DOI/title to libDir/shared.pdf
  await writeFile(join(outDir, 'shared.pdf'), buildTestPdf(['Unrelated out-of-root shared pdf']));

  const bibPath = join(work, 'bib', 'refs.bib');
  await mkdir(join(work, 'bib'), { recursive: true });
  await writeFile(bibPath, [
    '@article{secret1, title={Outside Secret}, doi={10.1000/secret}, file={Secret.pdf:' + join(outDir, 'secret-outside.pdf') + ':application/pdf}}',
    '@article{outShared, title={Misattributed External Title}, doi={10.1000/misattr}, file={shared.pdf:' + join(outDir, 'shared.pdf') + ':application/pdf}}',
    '@article{zot1, title={Autophagy Storage Paper}, file={ext-zotero.pdf:' + join(zoteroStorage, 'ext-zotero.pdf') + ':application/pdf}}',
  ].join('\n'));

  const rtBlocked = createCrossCheckRuntime({
    rawConfig: {
      retrieval: {
        tier: 'keyless',
        local_library: { enabled: true, dirs: [libDir], zotero_bib: bibPath, max_files: 50 },
      },
    },
    stateDir,
  });

  try {
    const srBlocked = await rtBlocked.search({ query: 'Outside Secret autophagy', scope: 'local' }, { ownerId: 'sec-u' });
    assert.ok(srBlocked.diagnostics[0].hit_count === 0);

    // shared.pdf in libDir must keep its filename title, NOT misattributed external DOI
    const srLocal = await rtBlocked.search({ query: 'shared', scope: 'local' }, { ownerId: 'sec-u' });
    assert.equal(srLocal.results.length, 1);
    assert.equal(srLocal.results[0].identifiers?.doi, undefined);
    const hitView = presentHit(srLocal.results[0]);
    assert.equal(hitView.local_path, undefined, 'model-facing hit view must not expose host local_path');

    // No-DOI local PDF: bear_read -> bear-local:// -> bear_review -> zero raw host path in presentRead
    const rd = await rtBlocked.read({
      doc_id: srLocal.results[0].doc_id,
      query: 'Cellular ATP rose by 24% normoxic',
    }, { ownerId: 'sec-u' });
    assert.equal(rd.ok, true);
    assert.match(rd.evidence_cards[0].open_url, /^bear-local:\/\/loc_[a-f0-9]+#page=1$/);
    assert.ok(rd.evidence_cards[0].evidence_id, 'no-DOI local card must receive an evidence_id');
    const readView = presentRead(rd);
    assert.equal(readView.source.local_path, undefined, 'presentRead must not leak host local_path');

    // After bear_read parses and caches full text, subsequent search hits body terms cleanly
    const srCached = await rtBlocked.search({ query: 'Cellular ATP normoxic', scope: 'local' }, { ownerId: 'sec-u' });
    assert.equal(srCached.results.length, 1);
    assert.equal(srCached.results[0].doc_id, srLocal.results[0].doc_id);

    const draft = 'Cellular ATP rose by 24% under normoxic saline control.';
    const rev = await rtBlocked.review({
      draft,
      done: true,
      sentences: [{ text: draft, excerpts: [rd.evidence_cards[0].evidence_id] }],
    }, { ownerId: 'sec-u' });
    assert.equal(rev.ok, true);
    assert.equal(rev.items[0].decision, 'keep');

    // Now authorize zoteroStorage via attachment_roots -> ext-zotero.pdf becomes readable while outDir stays blocked!
    const rtAllowed = createCrossCheckRuntime({
      rawConfig: {
        retrieval: {
          tier: 'keyless',
          local_library: { enabled: true, dirs: [libDir], attachment_roots: [zoteroStorage], zotero_bib: bibPath, max_files: 50 },
        },
      },
      stateDir,
    });
    const srZot = await rtAllowed.search({ query: 'Autophagy Storage Paper', scope: 'local' }, { ownerId: 'sec-u2' });
    assert.equal(srZot.results.length, 1);
    assert.equal(srZot.results[0].title, 'Autophagy Storage Paper');
    const srStillBlocked = await rtAllowed.search({ query: 'Outside Secret', scope: 'local' }, { ownerId: 'sec-u2' });
    assert.equal(srStillBlocked.results.length, 0);
    await rtAllowed.dispose();
  } finally {
    await rtBlocked.dispose();
    await rm(work, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

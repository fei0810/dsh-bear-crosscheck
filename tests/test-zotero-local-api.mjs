/**
 * @fileoverview D2 Zotero 7+ Local HTTP API 直连客户端、附件白名单隔离与离线缓存测试。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createLocalLibrary } from '../plugin/local-library.mjs';
import { buildZoteroAttachmentCandidates } from '../plugin/zotero-client.mjs';

function makeMinimalPdf(text) {
  const safe = String(text).replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(out));
    out += `${o}\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function startMockZotero(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

test('zotero-client searches Local API, enforces independent attachment_roots, reads PDF, and falls back to offline cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bear-zotero-test-'));
  const stateRoot = join(root, 'state');
  const storageDir = join(root, 'zotero-storage');
  const bibDir = join(root, 'bib-only-dir');
  const outsideDir = join(root, 'outside');
  await mkdir(join(storageDir, 'ATTKEY01'), { recursive: true });
  await mkdir(bibDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const allowedPdf = join(storageDir, 'ATTKEY01', 'AlphaFold.pdf');
  const bibDirPdf = join(bibDir, 'UnauthSameBibDir.pdf');
  const outsidePdf = join(outsideDir, 'Secret.pdf');
  await writeFile(allowedPdf, makeMinimalPdf('AlphaFold predicted protein coordinates with atomic accuracy in 2021.'));
  await writeFile(bibDirPdf, makeMinimalPdf('Should NOT be readable via Zotero HTTP API without attachment_roots.'));
  await writeFile(outsidePdf, makeMinimalPdf('Outside root secret content.'));
  const symlinkInStorage = join(storageDir, 'ATTKEY01', 'Escape.pdf');
  await symlink(outsidePdf, symlinkInStorage).catch(() => {});
  const bibFile = join(bibDir, 'library.bib');
  await writeFile(bibFile, '% empty bib\n', 'utf8');

  const items = [
    {
      key: 'ITEM0001',
      data: {
        itemType: 'journalArticle',
        title: 'Highly accurate protein structure prediction with AlphaFold',
        creators: [{ firstName: 'John', lastName: 'Jumper' }],
        date: '2021-07-15',
        publicationTitle: 'Nature',
        DOI: '10.1038/s41586-021-03819-2',
        abstractNote: 'Protein folding benchmark study.',
      },
      meta: { numChildren: 1 },
    },
    {
      key: 'ITEM0002',
      data: {
        itemType: 'journalArticle',
        title: 'BibDir Unauth Paper',
        creators: [{ name: 'Alice Smith' }],
        date: '2024',
        DOI: '10.1000/bibdir-unauth',
      },
      meta: { numChildren: 1 },
    },
    {
      key: 'ITEM0003',
      data: {
        itemType: 'journalArticle',
        title: 'Remote UNC Evil Paper',
        creators: [{ name: 'Mallory' }],
        date: '2024',
      },
      meta: { numChildren: 1 },
    },
  ];

  const childrenMap = {
    ITEM0001: [{
      key: 'ATTKEY01',
      data: { itemType: 'attachment', linkMode: 'imported_file', contentType: 'application/pdf', filename: 'AlphaFold.pdf' },
      links: { enclosure: { href: pathToFileURL(allowedPdf).href } },
    }],
    ITEM0002: [{
      key: 'ATTKEY02',
      data: { itemType: 'attachment', linkMode: 'linked_file', contentType: 'application/pdf', path: bibDirPdf },
    }],
    ITEM0003: [{
      key: 'ATTKEY03',
      data: { itemType: 'attachment', linkMode: 'linked_file', contentType: 'application/pdf', path: symlinkInStorage },
      links: { enclosure: { href: 'file://evil.host/share/paper.pdf' } },
    }],
  };

  let mode = 'ok';
  const mock = await startMockZotero((req, res) => {
    if (mode === '403') { res.writeHead(403); res.end(); return; }
    if (mode === '302') { res.writeHead(302, { Location: 'http://169.254.169.254/' }); res.end(); return; }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/users/0/items/top') {
      const q = (u.searchParams.get('q') || '').toLowerCase();
      const hits = items.filter(it => !q || JSON.stringify(it.data).toLowerCase().includes(q));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Zotero-API-Version': '3' });
      res.end(JSON.stringify(hits));
      return;
    }
    const ch = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(u.pathname);
    if (ch) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(childrenMap[ch[1]] ?? []));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    let attachRoots = [storageDir];
    const lib = createLocalLibrary({
      stateRoot,
      getConfig: () => ({
        retrieval: {
          local_library: {
            enabled: true,
            dirs: [],
            attachment_roots: attachRoots,
            zotero_bib: bibFile,
            zotero_api: true,
            zotero_port: mock.port,
          },
        },
      }),
    });

    // 1. Live search + read authorized storage PDF
    const sr = await lib.search({ query: 'AlphaFold', limit: 5 });
    assert.equal(sr.status, 'completed');
    assert.equal(sr.successful, true);
    const af = sr.candidates.find(c => c.document.doc_id === 'zot_ITEM0001_ATTKEY01');
    assert.ok(af, 'should find AlphaFold via Zotero Local API');
    assert.equal(af.document.attachment_status, 'authorized');
    const rd = await lib.read({ doc_id: 'zot_ITEM0001_ATTKEY01', query: 'atomic accuracy' });
    assert.equal(rd.ok, true);
    assert.match(rd.passages[0]?.text || '', /atomic accuracy/i);

    // 2. Zotero must NOT inherit bibDir authorization!
    const sr2 = await lib.search({ query: 'BibDir', limit: 5 });
    const unauth = sr2.candidates.find(c => c.document.doc_id === 'zot_ITEM0002_ATTKEY02');
    assert.ok(unauth, 'metadata still visible');
    assert.equal(unauth.document.attachment_status, 'outside_allowed_roots');
    assert.equal(JSON.stringify(sr2).includes(bibDirPdf), false, 'must never leak host absolute path');
    const rd2 = await lib.read({ doc_id: 'zot_ITEM0002_ATTKEY02' });
    assert.equal(rd2.ok, false);
    assert.equal(rd2.degradations?.[0]?.reason_code, 'zotero_attachment_outside_allowed_roots');
    assert.equal(JSON.stringify(rd2).includes(bibDir), false, 'error must not leak host absolute path');

    // 3. Symlink escape & remote file:// host must be blocked
    const sr3 = await lib.search({ query: 'Remote UNC', limit: 5 });
    const bad = sr3.candidates.find(c => c.document.doc_id === 'zot_ITEM0003_ATTKEY03');
    assert.ok(bad);
    assert.equal(bad.document.attachment_status, 'outside_allowed_roots');
    const rd3 = await lib.read({ doc_id: 'zot_ITEM0003_ATTKEY03' });
    assert.equal(rd3.ok, false);
    assert.equal(buildZoteroAttachmentCandidates({ key: 'X', links: { enclosure: { href: 'file://evil.host/share/a.pdf' } }, data: {} }, [storageDir]).length, 0);

    // 4. storage: and attachments: mapping uses child.key (not parent item key)
    const mapped = buildZoteroAttachmentCandidates({
      key: 'CHILD99',
      data: { linkMode: 'imported_file', path: 'storage:Paper.pdf', filename: 'Paper.pdf' },
    }, [storageDir]);
    assert.deepEqual(mapped, [join(storageDir, 'CHILD99', 'Paper.pdf')]);
    const linked = buildZoteroAttachmentCandidates({
      key: 'CHILD100',
      data: { linkMode: 'linked_file', path: 'attachments:2026/Paper.pdf' },
    }, [storageDir]);
    assert.deepEqual(linked, [join(storageDir, '2026', 'Paper.pdf')]);

    // 5. HTTP 403 -> zotero_api_disabled, HTTP 302 -> zotero_invalid_response
    mode = '403';
    const sr403 = await lib.search({ query: 'AlphaFold', limit: 5 });
    assert.equal(sr403.successful, false);
    assert.equal(sr403.degradations?.[0]?.reason_code, 'zotero_api_disabled');
    assert.ok(sr403.candidates.length >= 1, 'should fall back to offline cache on 403');

    mode = '302';
    const sr302 = await lib.search({ query: 'AlphaFold', limit: 5 });
    assert.equal(sr302.successful, false);
    assert.equal(sr302.degradations?.[0]?.reason_code, 'zotero_invalid_response');

    // 6. Zotero closed -> offline cache hits, revoking attachment_roots immediately blocks PDF read
    await mock.close();
    const srOff = await lib.search({ query: 'AlphaFold', limit: 5 });
    assert.equal(srOff.successful, false);
    assert.equal(srOff.degradations?.[0]?.reason_code, 'zotero_unavailable');
    assert.ok(srOff.candidates.some(c => c.document.doc_id === 'zot_ITEM0001_ATTKEY01'));

    attachRoots = [];
    const rdRevoked = await lib.read({ doc_id: 'zot_ITEM0001_ATTKEY01' });
    assert.equal(rdRevoked.ok, false);
    assert.equal(rdRevoked.degradations?.[0]?.reason_code, 'zotero_attachment_outside_allowed_roots');
  } finally {
    await mock.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('zotero-client fans out bilingual multi-term fallback queries and respects limit > 12', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bear-zotero-multi-'));
  const stateRoot = join(root, 'state');
  const seenUrls = [];
  const items = Array.from({ length: 16 }, (_, i) => ({
    key: `ITEM${String(i + 1).padStart(4, '0')}`,
    data: {
      itemType: 'journalArticle',
      title: i === 0
        ? 'Cost-effectiveness of cancer screening programs'
        : `Cancer biomarker study ${i + 1}`,
      creators: [{ lastName: `Author${i + 1}` }],
      date: '2025',
      abstractNote: i === 0 ? 'Health economics evaluation of cancer screening.' : 'Oncology study.',
    },
    meta: { numChildren: 0 },
  }));

  const mock = await startMockZotero((req, res) => {
    seenUrls.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/users/0/items/top') {
      const q = (u.searchParams.get('q') || '').toLowerCase();
      const lim = Number(u.searchParams.get('limit') || 10);
      // Simulate strict Zotero AND matching across spaces
      const terms = q.split(/\s+/).filter(Boolean);
      const hits = items.filter(it => {
        const hay = `${it.data.title} ${it.data.abstractNote}`.toLowerCase();
        return terms.every(t => hay.includes(t));
      }).slice(0, lim);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(hits));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const lib = createLocalLibrary({
      stateRoot,
      getConfig: () => ({
        retrieval: {
          local_library: { enabled: true, dirs: [], attachment_roots: [], zotero_api: true, zotero_port: mock.port },
        },
      }),
    });

    // 1. Multi-term bilingual query falls back to sub-queries and ranks the best match first
    const srMulti = await lib.search({
      query: '癌症 卫生经济学 cost-effectiveness cancer economics',
      limit: 10,
    });
    assert.equal(srMulti.status, 'completed');
    assert.equal(srMulti.candidates[0]?.document?.doc_id, 'zot_ITEM0001_meta');
    assert.ok(seenUrls.some(u => u.includes('qmode=everything')), 'fallback should pass qmode=everything');

    // 2. limit=20 returns all 16 items (no longer capped at 12!)
    const srMany = await lib.search({ query: 'cancer', limit: 20 });
    assert.equal(srMany.candidates.length, 16);

    // 3. stats() signals live_api instead of misleading indexed_docs: 0
    const st = lib.stats();
    assert.equal(st.zotero_mode, 'live_api');
    assert.equal(Object.hasOwn(st, 'indexed_docs'), false);
  } finally {
    await mock.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

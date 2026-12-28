/**
 * @fileoverview B3-1 单文件零 CDN 交互 HTML 核稿报告安全、CSP 与行为测试。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { renderInteractiveHtmlReport } from '../plugin/html-report.mjs';
import { executeReviewRequest } from '../plugin/review-runner.mjs';
import { sanitizePathForError } from '../plugin/workspace-input.mjs';

const sha256B64 = text => createHash('sha256').update(text, 'utf8').digest('base64');

function verifyCspAndScript(html) {
  const cspMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(cspMatch, 'CSP meta tag must exist');
  const csp = cspMatch[1];
  assert.ok(csp.includes("default-src 'none'"), 'CSP must deny default-src');
  assert.ok(!csp.includes("'unsafe-inline'"), 'CSP must not allow unsafe-inline');
  assert.ok(!csp.includes("'unsafe-eval'"), 'CSP must not allow unsafe-eval');

  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert.ok(styleMatch, 'inline style must exist');
  const expectedStyleHash = `sha256-${sha256B64(styleMatch[1])}`;
  assert.ok(csp.includes(`style-src '${expectedStyleHash}'`), 'CSP style-src hash must match exact style bytes');

  const scriptTags = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptTags.length, 2, 'must contain exactly 2 script tags: JSON data + static renderer');

  const dataJson = scriptTags[0][1];
  const jsBody = scriptTags[1][1];
  const expectedJsHash = `sha256-${sha256B64(jsBody)}`;
  assert.ok(csp.includes(`script-src '${expectedJsHash}'`), 'CSP script-src hash must match exact static script bytes');

  assert.equal(/\binnerHTML\b|\binsertAdjacentHTML\b|\bouterHTML\b|\bdocument\.write\b/.test(jsBody), false, 'renderer must not use HTML sink APIs');
  assert.equal(/https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i.test(html), false, 'must have zero CDN references');
  assert.doesNotThrow(() => new vm.Script(jsBody), 'static renderer JS must parse cleanly');
  return { parsed: JSON.parse(dataJson), dataJson, jsBody };
}

test('html-report escapes XSS payloads, special Wiley SICI DOI, and strips absolute paths', () => {
  const evilTitle = 'Study </script><img src=x onerror=alert(1)> & \u2028 line\u2029sep';
  const wileyDoi = '10.1002/(SICI)1097-0215(19990719)82:2<355::AID-IJC8>3.0.CO;2-1';
  const absPath = join(homedir(), 'secret-manuscripts', 'paper.tex');

  const html = renderInteractiveHtmlReport({
    format: 'crosscheck.batch_audit.v1',
    status: 'partial',
    source_file: absPath,
    items: [
      {
        key: 'xss2026',
        status: 'fabricated_doi',
        reason: evilTitle,
        claimed: { title: evilTitle, doi: wileyDoi },
        canonical: { title: evilTitle, doi: wileyDoi, url: 'javascript:alert(1)' },
      },
      {
        key: 'cred2026',
        status: 'retracted',
        reason: 'Retracted study',
        canonical: { title: 'Bad Paper', url: 'https://user:pass@example.com/paper' },
      },
      {
        key: 'ok2026',
        status: 'verified',
        reason: '已核验',
        canonical: { title: 'Good Paper', doi: '10.1038/s41586-021-03819-2', url: 'https://doi.org/10.1038/s41586-021-03819-2' },
      },
      {
        key: 'unv2026',
        status: 'unverified',
        reason: 'No abstract available',
      },
    ],
    summary: {
      total: 100,
      detected_total: 180,
      verified: 90,
      issues: 2,
      unverified: 8,
      retracted: 1,
      fabricated_doi: 1,
      truncated_entries: 80,
      next_offset: 100,
    },
    workflow_gates: { mode: 'shadow', passed: true, adoption_allowed: true },
  });

  const { parsed, dataJson } = verifyCspAndScript(html);
  assert.equal(dataJson.includes('</script'), false, 'JSON block must never contain raw </script');
  assert.equal(dataJson.includes('<img'), false, 'JSON block must escape <');
  assert.equal(dataJson.includes('\u2028'), false, 'JSON block must escape U+2028');
  assert.equal(dataJson.includes('\u2029'), false, 'JSON block must escape U+2029');
  assert.equal(html.includes(homedir()), false, 'HTML must not leak host homedir path');
  assert.equal(parsed.source_file, 'paper.tex');
  assert.equal(parsed.partial, true);
  assert.match(parsed.partial_note, /100\s*\/\s*180/);
  assert.equal(parsed.items[0].key, 'cred2026', 'retracted must sort first');
  assert.equal(parsed.items[0].canonical.url, null, 'URL with credentials must be stripped');
  assert.equal(parsed.items[0].waivable, false);
  assert.equal(parsed.items[1].key, 'xss2026', 'fabricated_doi must sort second');
  assert.equal(parsed.items[1].canonical.url, null, 'javascript: URL must be stripped');
  assert.equal(parsed.items[1].waivable, false);
  assert.equal(parsed.items[2].waivable, true, 'normal unverified item is waivable for draft export');
  assert.equal(parsed.items[1].canonical.doi, wileyDoi, 'valid Wiley SICI DOI must round-trip cleanly');
});

test('html-report marks hard_gate sentence items as non-waivable and keeps partial chunk note', () => {
  const html = renderInteractiveHtmlReport({
    format: 'crosscheck.review.v1',
    source_file: 'sections/results.md',
    source_sha256: 'abc123def456',
    section_id: 'results',
    chunk_index: 1,
    chunk_total: 3,
    items: [
      {
        original: 'Mortality dropped by 50%.',
        revision: '',
        decision: 'unverified',
        hard_gate: true,
        gate_id: 'G3_polarity_flip',
        reason: '极性相反',
        line_start: 10,
        line_end: 10,
        evidence: [{ quote: 'No significant difference in mortality.', url: 'https://doi.org/10.1056/nejmoa2022926', scope: 'abstract_only' }],
      },
      {
        original: 'Sample size was 120 patients.',
        revision: 'Sample size was 120 patients.',
        decision: 'keep',
        reason: '',
        evidence: [],
      },
    ],
  });
  const { parsed } = verifyCspAndScript(html);
  assert.equal(parsed.partial, true);
  assert.match(parsed.partial_note, /1\s*\/\s*3/);
  assert.equal(parsed.summary.hard_gates, 1);
  assert.equal(parsed.items[0].hard_gate, true);
  assert.equal(parsed.items[0].gate_id, 'G3_polarity_flip');
  assert.equal(parsed.items[0].waivable, false);
  assert.ok(parsed.items[0].anchor_sha256.length === 64);
});

test('review-runner writes HTML without overwriting on section_plan preview and keeps onReport as Markdown', async () => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'bear-html-ws-')));
  try {
    await writeFile(join(ws, 'draft.md'), 'Alpha sentence one.\n\nBeta sentence two.\n', 'utf8');
    const existingHtml = '<html><body>ORIGINAL FULL REPORT</body></html>';
    await mkdir(join(ws, 'reports'), { recursive: true });
    await writeFile(join(ws, 'reports', 'out.html'), existingHtml, 'utf8');

    let capturedMd = '';
    const planRes = await executeReviewRequest({
      args: { file_path: 'draft.md', report_path: 'reports/out.html' },
      workspaceRoots: [ws],
      onReport: md => { capturedMd = md; },
      attachGates: r => ({ ...r, workflow_gates: { mode: 'shadow', passed: true, adoption_allowed: true } }),
    });
    assert.equal(planRes.ok, true);
    assert.equal(planRes.format, 'crosscheck.section_plan.v1');
    assert.equal(planRes.report_artifacts?.skipped, true);
    assert.equal(await readFile(join(ws, 'reports', 'out.html'), 'utf8'), existingHtml, 'section_plan must NOT overwrite existing HTML report');

    // Now run a real sentence review writing to reports/final.html
    let mdCallback = '';
    const revRes = await executeReviewRequest({
      args: {
        file_path: 'draft.md',
        report_path: 'reports/final.html',
        sentences: [{ original: 'Alpha sentence one.', text: 'Alpha sentence one.', excerpts: ['e1'] }],
      },
      workspaceRoots: [ws],
      finishSentenceReview: (_oid, a) => ({
        ok: true,
        format: 'crosscheck.review.v1',
        draft: a.draft,
        source_file: a.source_file,
        items: [{ at: 0, original: 'Alpha sentence one.', revision: 'Alpha sentence one.', decision: 'keep', reason: '', evidence: [] }],
      }),
      attachGates: r => ({ ...r, workflow_gates: { mode: 'shadow', passed: true, adoption_allowed: true } }),
      onReport: md => { mdCallback = md; },
    });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.report_artifacts?.ok, true);
    assert.equal(revRes.report_artifacts?.report_format, 'html');
    assert.ok(mdCallback.startsWith('# Bear CrossCheck'), 'onReport must stay compact Markdown, never raw HTML');
    const writtenHtml = await readFile(join(ws, 'reports', 'final.html'), 'utf8');
    verifyCspAndScript(writtenHtml);
    assert.equal(writtenHtml.includes(ws), false, 'written HTML must not contain workspace real path');
    assert.equal(capturedMd.includes('<!DOCTYPE html>'), false);

    // sanitizePathForError strips absolute directory prefixes
    assert.equal(sanitizePathForError('/Users/someone/private/manuscript.tex'), 'manuscript.tex');
    assert.equal(sanitizePathForError('~/Documents/secret.md'), 'secret.md');
    assert.equal(sanitizePathForError('sections/intro.tex'), 'sections/intro.tex');
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

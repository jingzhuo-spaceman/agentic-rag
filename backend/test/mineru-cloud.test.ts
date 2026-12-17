import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseMineru } from '../src/integrations/mineru-cloud.ts';

test('uploads before saving the batch and resumes polling', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mineru-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'sample.pdf');
  writeFileSync(filePath, 'PDF');
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let saved: string | null = null;
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls++;
    if (calls === 1) {
      assert.equal(String(url), 'https://mineru.net/api/v4/file-urls/batch');
      assert.equal((options?.headers as Record<string, string>).Authorization, 'Bearer secret');
      return Response.json({ code: 0, data: { batch_id: 'batch-1', file_urls: ['https://upload.example/object?signature=secret'] } });
    }
    if (calls === 2) {
      assert.equal(saved, null);
      assert.equal(options?.method, 'PUT');
      assert.equal(Buffer.from(options?.body as Uint8Array).toString(), 'PDF');
      assert.equal(options?.headers, undefined);
      return new Response(null, { status: 200 });
    }
    assert.equal(String(url), 'https://mineru.net/api/v4/extract-results/batch/batch-1');
    return Response.json({ code: 0, data: { extract_result: [{ state: 'running' }] } });
  };
  const input = { filePath, token: 'secret', batchId: null, saveBatchId: (id: string | null) => { saved = id; } };
  assert.deepEqual(await parseMineru(input), { state: 'pending' });
  assert.equal(saved, 'batch-1');
  assert.deepEqual(await parseMineru({ ...input, batchId: saved }), { state: 'pending' });
});

test('extracts full.md from a completed result archive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mineru-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'full.md'), '# Extracted');
  writeFileSync(join(dir, 'other.md'), 'other');
  execFileSync('zip', ['-q', 'result.zip', 'other.md', 'full.md'], { cwd: dir });
  const zip = readFileSync(join(dir, 'result.zip'));
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? Response.json({ code: 0, data: { extract_result: [{ state: 'done', full_zip_url: 'https://cdn-mineru.openxlab.org.cn/result.zip' }] } })
    : new Response(zip);
  assert.deepEqual(await parseMineru({ filePath: '', token: 'secret', batchId: 'batch-1', saveBatchId: () => assert.fail() }), { state: 'complete', markdown: '# Extracted' });
});

test('rejects failed uploads, bad results and oversized downloads without exposing secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mineru-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'sample.pdf');
  writeFileSync(filePath, 'PDF');
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let saved = false;
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? Response.json({ code: 0, data: { batch_id: 'id', file_urls: ['https://upload.example/?secret=secret'] } })
    : new Response('secret', { status: 403 });
  const input = { filePath, token: 'secret', batchId: null, saveBatchId: () => { saved = true; } };
  await assert.rejects(parseMineru(input), { message: 'MinerU processing failed' });
  assert.equal(saved, false);
  globalThis.fetch = async () => Response.json({ code: 0, data: { extract_result: [{ state: 'failed', err_msg: 'secret' }] } });
  await assert.rejects(parseMineru({ ...input, batchId: 'id' }), { message: 'MinerU processing failed' });
  calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? Response.json({ code: 0, data: { extract_result: [{ state: 'done', full_zip_url: 'https://cdn-mineru.openxlab.org.cn/result.zip' }] } })
    : new Response('x', { headers: { 'content-length': String(65 * 1024 * 1024) } });
  await assert.rejects(parseMineru({ ...input, batchId: 'id' }), { message: 'MinerU processing failed' });
});

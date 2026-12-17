import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parseLocalMineru } from '../src/integrations/mineru-local.ts';
import { createWorker } from '../src/documents/ingestion-worker.ts';
import type { KnowledgeStore } from '../src/database/knowledge-store.ts';

test('local parser passes literal arguments, forces local models, and removes output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mineru-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'fake mineru');
  const capture = join(dir, 'capture.json');
  await writeFile(executable, `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({args: process.argv.slice(2), source: process.env.MINERU_MODEL_SOURCE}));\nfs.writeFileSync(process.argv[5], '# Parsed\\ncontents');\n`);
  await chmod(executable, 0o700);
  const input = join(dir, 'input ; literal.pdf');
  assert.equal(await parseLocalMineru(input, executable), '# Parsed\ncontents');
  const result = JSON.parse(await readFile(capture, 'utf8'));
  assert.deepEqual([result.args[0], result.args[1], result.args[2], ...result.args.slice(4)], ['parse', input, '-o', '--tier', 'standard']);
  assert.equal(result.source, 'local');
  await assert.rejects(readFile(result.args[3]), { code: 'ENOENT' });
});

test('local parser reports sanitized failures and rejects oversized output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mineru-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'fake');
  await writeFile(executable, `#!${process.execPath}\nprocess.stderr.write('private secret'); process.exit(1);\n`);
  await chmod(executable, 0o700);
  await assert.rejects(parseLocalMineru('secret.pdf', executable), { message: 'Local MinerU processing failed' });
  await writeFile(executable, `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv[5], Buffer.alloc(17 * 1024 * 1024));\n`);
  await assert.rejects(parseLocalMineru('secret.pdf', executable), { message: 'Local MinerU processing failed' });
  await assert.rejects(parseLocalMineru('secret.pdf', join(dir, 'missing')), { message: 'Local MinerU processing failed' });
});

test('local parser isolates uploaded files and selects tiers by format', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mineru-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'fake');
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const { dirname } = require('node:path');
const [, , , input, , output, , tier, ...options] = process.argv;
fs.writeFileSync(output, JSON.stringify({ input, tier, options, text: fs.readFileSync(input, 'utf8'), files: fs.readdirSync(dirname(input)) }));
`);
  await chmod(executable, 0o700);

  for (const [format, tier] of [['html', 'flash'], ['docx', 'flash'], ['png', 'basic']] as const) {
    const original = join(dir, `original.${format}`);
    await writeFile(original, format);
    const result = JSON.parse(await parseLocalMineru(original, executable, format));
    assert.notEqual(dirname(result.input), dir);
    assert.deepEqual(result.files, [`source.${format}`]);
    assert.equal(result.text, format);
    assert.equal(result.tier, tier);
    assert.deepEqual(result.options, format === 'png' ? ['--ocr-mode', 'ocr'] : []);
    await assert.rejects(readFile(result.input), { code: 'ENOENT' });
    assert.equal(await readFile(original, 'utf8'), format);
  }
});

test('worker selects the injected local parser before cloud', async () => {
  let ready = false;
  const store = {
    claim: async () => ({ id: 'id', format: 'pdf', batchId: null }),
    filePath: () => '/tmp/input.pdf',
    ready: async (_id: string, sections: unknown[]) => { ready = sections.length > 0; return ready; },
    fail: async () => assert.fail('worker failed'),
  } as unknown as KnowledgeStore;
  const worker = createWorker(store, 'token', async () => { throw new Error('cloud called'); }, async (path) => {
    assert.equal(path, '/tmp/input.pdf');
    return '# Heading\nLocal content';
  });
  assert.equal(await worker.tick(), true);
  assert.equal(ready, true);
});

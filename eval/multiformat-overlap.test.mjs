import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, scoreOverlap, tokenize } from './multiformat-overlap.mjs';

const cases = JSON.parse(await readFile(new URL('./multiformat-cases.json', import.meta.url), 'utf8')).cases;
const references = JSON.parse(await readFile(new URL('./multiformat-references.json', import.meta.url), 'utf8')).references;

test('references independently cover all answerable cases and calculated differences', () => {
  assert.equal(Object.keys(references).length, 22);
  assert.match(references['cross-01'], /360箱.*400箱.*40箱/);
  assert.match(references['cross-03'], /420单.*450单.*30单/);
  assert.equal(evaluate({ answers: [] }, cases, references).coverage.excludedNegative, 4);
  assert.throws(() => evaluate({ answers: [] }, cases, { ...references, extra: '额外' }), /cover exactly/);
});

test('tokenization, clipped recall, sequence order and empty answers are deterministic', () => {
  assert.deepEqual(tokenize('Ａ，甲 １!'), ['a', '甲', '1']);
  const exact = scoreOverlap('甲乙丙丁', '甲乙丙丁');
  assert.equal(exact.rouge1Recall, 1);
  assert.equal(exact.rougeLRecall, 1);
  assert.equal(exact.bleu4, 1);
  assert.equal(exact.meteorExact, 1 - 0.5 / 64);
  const reordered = scoreOverlap('乙甲甲', '甲乙乙');
  assert.equal(reordered.rouge1Recall, 2 / 3);
  assert.equal(reordered.rougeLRecall, 1 / 3);
  assert.ok(scoreOverlap('甲丁乙', '甲乙').meteorExact < scoreOverlap('甲乙', '甲乙').meteorExact);
  assert.deepEqual(scoreOverlap('', '甲乙'), { rouge1Recall: 0, rougeLRecall: 0, bleu4: 0, meteorExact: 0 });
  assert.throws(() => scoreOverlap('甲', '！'), /Reference/);
});

test('BLEU uses add-one smoothing at each order and brevity penalty', () => {
  const score = scoreOverlap('甲乙', '甲乙丙丁');
  assert.ok(Math.abs(score.bleu4 - Math.exp(-1)) < 1e-12);
  assert.ok(scoreOverlap('戊己庚辛', '甲乙丙丁').bleu4 > 0);
});

test('macro denominator includes missing, errors and non-answered responses, excluding negatives', () => {
  const answers = [
    { id: 'docx-01-exact', response: { status: 'answered', answer: references['docx-01-exact'] } },
    { id: 'docx-01-para', error: 'failed', response: { status: 'answered', answer: references['docx-01-para'] } },
    { id: 'docx-02-exact', response: { status: 'insufficient', answer: references['docx-02-exact'] } },
    { id: 'negative-01', response: { status: 'answered', answer: 'unsupported' } }
  ];
  const result = evaluate({ answers }, cases, references);
  assert.deepEqual(result.coverage, { answerable: 22, present: 1, missing: 21, excludedNegative: 4 });
  assert.equal(result.denominator, 22);
  assert.equal(result.macro.rouge1Recall, 1 / 22);
  assert.equal(result.macro.bleu4, 1 / 22);
  assert.throws(() => evaluate({ answers: [answers[0], answers[0]] }, cases, references), /Duplicate/);
  assert.throws(() => evaluate({}, cases, references), /answers array/);
});

test('CLI reads a report and prints JSON; invalid input fails', () => {
  const executable = fileURLToPath(new URL('./multiformat-overlap.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [executable, '/dev/stdin'], { input: '{"answers":[]}', encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).coverage.missing, 22);
  const invalid = spawnSync(process.execPath, [executable], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Usage/);
});

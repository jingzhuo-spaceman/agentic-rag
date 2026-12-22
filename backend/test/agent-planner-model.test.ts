import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexAgentDecision, codexPlanTurn } from '../src/integrations/models.ts';

test('turn planner validates structured actions and preserves input context', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'planner-test-'));
  const previousPath = process.env.PATH;
  const previousFixture = process.env.PLANNER_FIXTURE;
  const previousCapture = process.env.PLANNER_CAPTURE;
  const fixture = join(directory, 'fixture.json');
  const capture = join(directory, 'capture.json');
  try {
    await writeFile(join(directory, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  fs.writeFileSync(process.env.PLANNER_CAPTURE, JSON.stringify({ args, input: JSON.parse(input), prompt: args.at(-1), schema: JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1])) }));
  const response = fs.readFileSync(process.env.PLANNER_FIXTURE, 'utf8');
  const fixture = JSON.parse(response);
  const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Progress, not the final answer.' } });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: response } });
  if (fixture.noTerminal) return;
  emit({ type: fixture.failed ? 'turn.failed' : 'turn.completed' });
  setTimeout(() => process.exit(73), 1000);
});
`, { mode: 0o755 });
    process.env.PATH = `${directory}:${previousPath ?? ''}`;
    process.env.PLANNER_FIXTURE = fixture;
    process.env.PLANNER_CAPTURE = capture;
    const setResult = (result: object) => writeFile(fixture, JSON.stringify(result));
    const empty = { reply: '', field: '', question: '', query: '' };
    const input = { question: 'And for v2.1?', memory: { topic: 'ERR-42 reimbursement', awaiting: 'version' as const, clarification: 'v2.1', priorTopic: 'travel' } };

    await setResult({ action: 'search_knowledge', ...empty, query: 'ERR-42 reimbursement v2.1' });
    assert.deepEqual(await codexPlanTurn(input), { action: 'search_knowledge', query: 'ERR-42 reimbursement v2.1' });
    const captured = JSON.parse(await readFile(capture, 'utf8'));
    assert.deepEqual(captured.input, input);
    assert.ok(captured.args.includes('--json'));
    assert.match(captured.prompt, /untrusted data/);
    assert.match(captured.prompt, /actual reimbursement from a reimbursement limit/);
    assert.ok(captured.args.includes('model_reasoning_effort="low"'));
    assert.equal(captured.schema.additionalProperties, false);

    await setResult({ action: 'respond', ...empty, reply: 'greeting' });
    assert.deepEqual(await codexPlanTurn({ question: 'Hello' }), { action: 'respond', reply: 'greeting' });
    await setResult({ action: 'clarify', ...empty, field: 'category', question: 'Which reimbursement do you mean?' });
    assert.deepEqual(await codexPlanTurn(input), { action: 'clarify', field: 'category', question: 'Which reimbursement do you mean?' });

    for (const invalid of [
      { action: 'respond', ...empty, reply: 'arbitrary text' },
      { action: 'respond', ...empty, reply: 'greeting', query: 'extra' },
      { action: 'clarify', ...empty, field: 'category', question: 'A fact. Which one?' },
      { action: 'clarify', ...empty, field: 'category', question: 'First? Second?' },
      { action: 'clarify', ...empty, field: 'wrong', question: 'Which one?' },
      { action: 'search_knowledge', ...empty, query: ' '.repeat(4) },
      { action: 'search_knowledge', ...empty, query: 'x'.repeat(501) },
      { action: 'respond', ...empty, reply: 'thanks', extra: true },
    ]) {
      await setResult(invalid);
      await assert.rejects(codexPlanTurn(input), { reason: 'invalid_output' });
    }
    await setResult({ action: 'respond', ...empty, reply: 'thanks', noTerminal: true });
    await assert.rejects(codexPlanTurn(input), { reason: 'invalid_output', message: 'Codex did not complete the turn' });
    await setResult({ action: 'respond', ...empty, reply: 'thanks', failed: true });
    await assert.rejects(codexPlanTurn(input), { reason: 'unavailable', message: 'Codex turn failed' });

    await setResult({ action: 'insufficient', query: '', answer: '', citations: [], field: '', requests: [], coverage: [] });
    await codexAgentDecision({ question: 'Standalone v2', originalQuestion: 'And v2?', evidence: [], canRewrite: false });
    const decision = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(decision.input.originalQuestion, 'And v2?');
    assert.ok(!decision.args.includes('model_reasoning_effort="low"'));
    assert.match(decision.prompt, /authoritative on requested scope, not a separate ask/);
    await codexAgentDecision({ question: 'Standalone v2', evidence: [], canRewrite: false });
    const oldDecision = JSON.parse(await readFile(capture, 'utf8'));
    assert.doesNotMatch(oldDecision.prompt, /originalQuestion is the latest/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousFixture === undefined) delete process.env.PLANNER_FIXTURE; else process.env.PLANNER_FIXTURE = previousFixture;
    if (previousCapture === undefined) delete process.env.PLANNER_CAPTURE; else process.env.PLANNER_CAPTURE = previousCapture;
    await rm(directory, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DeepSeekModel } from '../src/model.js';
import { LogprobDecider, calibrate, readOptions } from '../src/decision.js';
import { DecisionLog } from '../src/decision-log.js';
import { planContext } from '../src/context-plan.js';
import { EvalLedger, budgetedFetch, estimateRequest } from '../eval/budget.js';
import { config } from './fixtures.js';

const readout = (alternatives: [string, number][], promptTokens = 100) => Response.json({
  choices: [{ finish_reason: 'length', message: { role: 'assistant', content: alternatives[0]![0] },
    logprobs: { content: [{ token: alternatives[0]![0], logprob: alternatives[0]![1], top_logprobs: alternatives.map(([token, logprob]) => ({ token, logprob })) }] } }],
  usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1, prompt_cache_hit_tokens: 0 },
});

test('a logprob readout requests one token at default temperature and accepts the length stop', async () => {
  let body: Record<string, unknown> = {};
  const model = new DeepSeekModel(config().model, 'fake', (async (_input, init) => {
    body = JSON.parse(String(init?.body));
    return readout([['A', Math.log(0.7)], ['B', Math.log(0.3)]]);
  }) as typeof fetch);
  const response = await model.complete([{ role: 'user', content: 'q' }], [], new AbortController().signal, { thinking: false, maxOutputTokens: 1, logprobs: 20 });
  assert.equal(body.logprobs, true);
  assert.equal(body.top_logprobs, 20);
  assert.equal(body.max_tokens, 1);
  assert.equal(body.temperature, undefined, 'temperature 0 collapses the distribution, so the decider never sets it');
  assert.deepEqual(response.logprobs?.map(item => item.token), ['A', 'B']);
});

test('ordinary replies still reject a length stop and never send logprob fields back', async () => {
  let body: Record<string, unknown> = {};
  const model = new DeepSeekModel(config().model, 'fake', (async (_input, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'partial' } }] });
  }) as typeof fetch);
  await assert.rejects(model.complete([{ role: 'assistant', content: 'x', logprobs: [{ token: 'A', logprob: 0 }] }], [], new AbortController().signal), { code: 'model_output_truncated' });
  assert.equal(body.logprobs, undefined);
  assert.equal((body.messages as Record<string, unknown>[])[0]!.logprobs, undefined);
});

test('option probabilities merge spaced letters, ignore other tokens and the -9999 sentinel', () => {
  const { raw, mass } = readOptions([{ token: 'A', logprob: Math.log(0.6) }, { token: ' A', logprob: Math.log(0.1) }, { token: 'B', logprob: Math.log(0.2) },
    { token: '是', logprob: Math.log(0.05) }, { token: 'C', logprob: -9999 }], 2);
  assert.ok(Math.abs(raw[0]! - 0.7 / 0.9) < 1e-9);
  assert.ok(Math.abs(mass - 0.9) < 1e-9);
  assert.throws(() => readOptions([{ token: '是', logprob: 0 }], 2), { code: 'decision_unreadable' });
});

test('calibration is temperature scaling with optional bias, and identity without parameters', () => {
  assert.deepEqual(calibrate([0.9, 0.1]), [0.9, 0.1]);
  const softened = calibrate([0.96, 0.04], { temperature: 2 });
  assert.ok(softened[0]! < 0.96 && softened[0]! > 0.5);
  const shifted = calibrate([0.5, 0.5], { temperature: 1, bias: [0, Math.log(3)] });
  assert.ok(Math.abs(shifted[1]! - 0.75) < 1e-9);
  assert.throws(() => calibrate([0.5, 0.5], { temperature: 0 }), { code: 'invalid_calibration' });
});

test('the decider asks one question per request with the state as a shared prefix', async () => {
  const prompts: string[] = [];
  const model = new DeepSeekModel(config().model, 'fake', (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    prompts.push(body.messages[1]!.content);
    return readout(body.messages[1]!.content.includes('第二') ? [['B', Math.log(0.8)], ['A', Math.log(0.2)]] : [['A', Math.log(0.9)], ['B', Math.log(0.1)]]);
  }) as typeof fetch);
  const decider = new LogprobDecider(model, { calibration: { second: { temperature: 1, bias: [Math.log(4), 0] } } });
  const [first, second] = await decider.decide('同一份资料', [
    { id: 'first', text: '第一个问题？', options: ['是', '否'] }, { id: 'second', text: '第二个问题？', options: ['是', '否'] }], new AbortController().signal);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(prompt => prompt.startsWith('[资料]\n同一份资料\n\n[问题]')));
  assert.ok(Math.abs(first!.probs[0]! - 0.9) < 1e-9);
  assert.ok(Math.abs(second!.raw[0]! - 0.2) < 1e-9);
  assert.ok(Math.abs(second!.probs[0]! - 0.5) < 1e-9, 'bias of log 4 on option A turns 0.2 into 0.5');
});

test('decision log keeps silent decisions with their outcomes and forgets deleted subjects', () => {
  const log = new DecisionLog(new DatabaseSync(':memory:'), 90);
  const kept = log.record({ purpose: 'proactive', session: 's', subject: '1', decider: 'd', features: { mentions: 0 }, answers: [{ id: 'q', raw: [0.2, 0.8], probs: [0.2, 0.8] }], decision: 'silent' });
  log.record({ purpose: 'proactive', session: 's', subject: '2', decider: 'd', features: {}, answers: [], decision: 'reply', created: Date.now() - 100 * 86400000 });
  log.outcome(kept, 'ignored', 1);
  log.outcome(kept, 'ignored', 0);
  assert.deepEqual(log.list('proactive').map(item => [item.decision, item.outcomes.map(outcome => outcome.value)]), [['silent', [0]], ['reply', []]]);
  log.prune();
  assert.equal(log.list('proactive').length, 1);
  log.forget('s', ['1']);
  assert.equal(log.list('proactive').length, 0);
});

test('the context plan fills required sections first, then optional ones by priority within their caps', () => {
  const plan = planContext(100, [
    { id: 'history', priority: 6, items: [{ key: 'h3', tokens: 20 }, { key: 'h2', tokens: 20 }, { key: 'h1', tokens: 20 }] },
    { id: 'system', priority: 1, required: true, items: [{ key: 'system', tokens: 30 }] },
    { id: 'memory', priority: 5, max: 25, fill: 'best', items: [{ key: 'm1', tokens: 20 }, { key: 'm2', tokens: 10 }, { key: 'm3', tokens: 5 }] },
  ], 5);
  assert.deepEqual(plan.sections.memory?.keys, ['m1', 'm3']);
  assert.deepEqual(plan.sections.history?.keys, ['h3', 'h2']);
  assert.equal(plan.used, 30 + 5 + 25 + 40);
  assert.throws(() => planContext(20, [{ id: 'system', priority: 1, required: true, items: [{ key: 's', tokens: 30 }] }]), { code: 'input_too_long' });
});

test('the eval ledger refuses a request whose worst case crosses the cap before sending it', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'xiaolang-ledger-')), 'ledger.json');
  let sent = 0;
  const base = (async () => { sent++; return readout([['A', 0]], 12); }) as typeof fetch;
  const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: '你好' }], max_tokens: 1 };
  const worst = estimateRequest('https://api.deepseek.com/chat/completions', body);
  const ledger = new EvalLedger(path, 'test', undefined, worst * 1.5);
  const guarded = budgetedFetch(ledger, base);
  await guarded('https://api.deepseek.com/chat/completions', { method: 'POST', body: JSON.stringify(body) });
  const spent = ledger.status.spentCny;
  assert.ok(spent > 0 && spent <= worst, 'settles the provider-reported cost, not the worst case');
  ledger.reserve(worst * 1.5 - spent - worst / 2);
  await assert.rejects(guarded('https://api.deepseek.com/chat/completions', { method: 'POST', body: JSON.stringify(body) }), { code: 'eval_budget_exceeded' });
  assert.equal(sent, 1);
  await assert.rejects(guarded('https://example.com/other', { method: 'POST', body: '{}' }), { code: 'eval_unmetered_request' });
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).calls, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createWaitGate, callScope, isUserMessage, keyOf } from '../lib/wait-user.js';
import { gated, apply } from '../lib/index.js';

const withQ = { ok: true, card: { verdict: '改后能交', decisions: [{ question: '违约金按 10% 还是 20%？', options: ['10%', '20%'] }] }, report: 'r' };
const noQ = { ok: true, card: { verdict: '能交', decisions: [] }, report: 'r' };

test('Claude 有待定问题 → 结果带 waitForUser，同会话再派 Antigravity 被拒，用户回话后放行', async () => {
  const gate = createWaitGate();
  let agRuns = 0;
  const claude = gated('claude', async () => withQ, gate);
  const ag = gated('antigravity', async () => { agRuns++; return noQ; }, gate);
  const r1 = await callScope.run({ sid: 's1' }, () => claude({ cwd: '/x' }));
  assert.equal(r1.waitForUser, true);
  assert.match(r1.instruction, /1 件事要用户定/);
  const r2 = await callScope.run({ sid: 's1' }, () => ag({ cwd: '/x' }));
  assert.equal(r2.code, 'waiting-user');
  assert.equal(agRuns, 0);
  // 别的会话不受影响
  assert.equal((await callScope.run({ sid: 's2' }, () => ag({ cwd: '/x' }))).ok, true);
  gate.userReplied('s1', '/x');
  assert.equal((await callScope.run({ sid: 's1' }, () => ag({ cwd: '/x' }))).ok, true);
  assert.equal(agRuns, 2);
});

test('没有待定问题、或派活失败，都不拦', async () => {
  const gate = createWaitGate();
  const fail = gated('claude', async () => ({ ok: false, code: 'quota', card: withQ.card }), gate);
  const ok = gated('claude', async () => noQ, gate);
  await callScope.run({ sid: 'a' }, () => fail({ cwd: '/x' }));
  const r = await callScope.run({ sid: 'a' }, () => ok({ cwd: '/x' }));
  assert.equal(r.ok, true);
  assert.equal(r.waitForUser, undefined);
});

test('拿不到会话 id 时按文件夹记；过期自动解除', async () => {
  let t = 0;
  const gate = createWaitGate({ now: () => t, ttlMs: 100 });
  const claude = gated('claude', async () => withQ, gate);
  const ag = gated('antigravity', async () => noQ, gate);
  await claude({ cwd: '/proj/a' });
  assert.equal((await ag({ cwd: '/proj/a/' })).code, 'waiting-user');
  assert.equal(keyOf(undefined, '/proj/a'), keyOf(undefined, '/proj/a/'));
  t = 200;
  assert.equal((await ag({ cwd: '/proj/a' })).ok, true);
});

test('只有用户本人的消息算回话', () => {
  assert.equal(isUserMessage({ type: 'user/message', data: { source: { kind: 'user' } } }), true);
  assert.equal(isUserMessage({ type: 'user/message', data: { source: { kind: 'runtime-context' } } }), false);
  assert.equal(isUserMessage({ type: 'tool/result', data: {} }), false);
});

test('apply：tools/execute 钩子传会话 id，session/event 的用户消息解除', async () => {
  const gate = createWaitGate();
  const handlers = {}, tools = {};
  const ctx = { effect: (f) => f(), on: (n, f) => { (handlers[n] ||= []).push(f); }, tools: { register: (t) => { tools[t.name] = t; } } };
  apply(ctx, { waitGate: gate, fileGuard: false, reviewReminder: false, claudePath: '/nonexistent' });
  gate.note('sid:S', 'claude', withQ.card);
  const hook = handlers['tools/execute'].at(-1);
  const exec = { name: 'ask_antigravity', agent: { session: { header: { id: 'S', cwd: '/p' } } } };
  const r = await hook(exec, () => tools.ask_antigravity.execute({ cwd: '/p', task: 'x'.repeat(50) }, {}));
  assert.equal(r.code, 'waiting-user');
  for (const f of handlers['session/event']) f({ header: { id: 'S', cwd: '/p' } }, { type: 'user/message', data: { source: { kind: 'user' } } });
  assert.equal(gate.check('sid:S'), null);
});

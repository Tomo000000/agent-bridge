import test from 'node:test';
import assert from 'node:assert/strict';
import { createWaitGate, callScope } from '../lib/wait-user.js';
import { gated, apply, ptcActive } from '../lib/index.js';

test('run_code 里调派单：默认照派', async () => {
  let runs = 0;
  const ask = gated('antigravity', async () => { runs++; return { ok: true }; }, createWaitGate());
  const r = await callScope.run({ sid: 's1', inPtc: true }, () => ask({ task: 'x' }, {}));
  assert.equal(r.ok, true); assert.equal(runs, 1);
});

test('refuseInPtc 打开时：run_code 里不派，回 use-direct', async () => {
  let runs = 0;
  const ask = gated('antigravity', async () => { runs++; return { ok: true }; }, createWaitGate(), { refuseInPtc: true });
  const r = await callScope.run({ sid: 's1', inPtc: true }, () => ask({ task: 'x' }, {}));
  assert.equal(r.code, 'use-direct'); assert.equal(runs, 0);
  const ok = await callScope.run({ sid: 's1' }, () => ask({ task: 'x' }, {}));
  assert.equal(ok.ok, true); assert.equal(runs, 1);
});

test('tools/execute 钩子：run_code 期间同会话的 ask_* 标成 inPtc，结束后清掉', async () => {
  const handlers = {}, tools = {};
  const ctx = { effect: (f) => f(), on: (n, f) => { (handlers[n] ||= []).push(f); }, tools: { register: (t) => { tools[t.name] = t; } } };
  apply(ctx, { waitGate: createWaitGate(), fileGuard: false, reviewReminder: false, claudePath: '/nonexistent' });
  const hook = handlers['tools/execute'].at(-1); assert.ok(hook, '注册了 tools/execute');
  const session = { header: { id: 'sess-9', cwd: '/tmp/p' } };
  const mk = (name) => ({ name, agent: { session } });
  let seen;
  await hook(mk('run_code'), async () => {
    assert.ok(ptcActive.size > 0);
    await hook(mk('ask_claude'), async () => { seen = callScope.getStore(); });
  });
  assert.equal(seen.inPtc, true);
  assert.equal(ptcActive.size, 0);
  await hook(mk('ask_claude'), async () => { seen = callScope.getStore(); });
  assert.equal(seen.inPtc, false);
});

test('真走一遍（refuseInPtc:true）：run_code 里调 ask_antigravity 立刻回 use-direct', async () => {
  const handlers = {}, tools = {};
  const ctx = { effect: (f) => f(), on: (n, f) => { (handlers[n] ||= []).push(f); }, tools: { register: (t) => { tools[t.name] = t; } } };
  apply(ctx, { waitGate: createWaitGate(), fileGuard: false, reviewReminder: false, claudePath: '/nonexistent', refuseInPtc: true });
  const hook = handlers['tools/execute'].at(-1);
  const session = { header: { id: 'S2', cwd: '/p' } };
  let r;
  await hook({ name: 'run_code', agent: { session } }, async () => {
    r = await hook({ name: 'ask_antigravity', agent: { session } }, () => tools.ask_antigravity.execute({ cwd: '/p', task: 'x'.repeat(50) }, {}));
  });
  assert.equal(r.code, 'use-direct');
});

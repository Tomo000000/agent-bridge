import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseCard, describeStep } from '../lib/card.js';
import { askClaude, handleProgress, isLocalRequest } from '../lib/index.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');

test('parseCard：取最后一个 card 块、去掉它、规整字段', () => {
  const t = '结论\n```card\n{"verdict":"能交"}\n```\n中间\n```card\n{"verdict":"改后能交","summary":"s","changes":[{"where":"w","from":"a","to":"b"},{"where":"空"}],"decisions":[{"question":"q","options":["x",3,"y"]}]}\n```';
  const { card, report } = parseCard(t);
  assert.equal(card.tone, 'warn');
  assert.equal(card.changes.length, 1);                 // from/to 都空的丢掉
  assert.deepEqual(card.decisions[0].options, ['x', 'y']);
  assert.ok(report.includes('中间') && !report.includes('改后能交'));
  assert.equal(parseCard('没有卡片').card, null);
  assert.equal(parseCard('x\n```card\n{坏的\n```').card, null);
  assert.equal(parseCard('x\n```card\n{坏的\n```').report, 'x');
});

test('describeStep：工具调用翻成人话', () => {
  assert.equal(describeStep('Read', { file_path: '/a/采购合同.docx' }), '读 采购合同.docx');
  assert.equal(describeStep('mcp__docx__read_document', { file_path: '/a/b.docx' }), '读 b.docx');
  assert.equal(describeStep('Edit', { file_path: '/a/c.md' }), '改 c.md');
  assert.equal(describeStep('Bash', { description: '统计字数' }), '统计字数');
  assert.equal(describeStep('mcp__x__foo', {}), 'foo');
});

async function fakeHome() {
  const home = await mkdtemp(join(tmpdir(), 'ab-card-'));
  await mkdir(join(home, 'proj'), { recursive: true });
  return home;
}

test('askClaude：任务单带卡片格式，返回解析好的 card，report 去掉卡片块，state 有任务和步骤', async () => {
  const home = await fakeHome();
  const prev = process.env.FAKE_MODE; process.env.FAKE_MODE = 'card';
  try {
    const r = await askClaude({ kind: 'review', cwd: join(home, 'proj'), task: '目标：复核采购合同的格式。\n文件：' + join(home, 'proj/a.docx') }, { home, claudePath: FAKE, mcpJson: null });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.card.verdict, '改后能交');
    assert.equal(r.card.decisions.length, 1);
    assert.equal(r.report, 'HAS_SPEC=true\n正文');
  } finally { if (prev === undefined) delete process.env.FAKE_MODE; else process.env.FAKE_MODE = prev; }
  const st = JSON.parse(await readFile(join(home, '.dsh/agent-bridge/state.json'), 'utf8'));
  assert.equal(st.status, 'idle');   // 进度写入排队，最后一定是 idle
});

function fakeRes() {
  const r = { code: 0, body: '' };
  r.writeHead = (c) => { r.code = c; }; r.end = (b) => { r.body = String(b ?? ''); };
  return r;
}

test('进度接口：本机请求读 state.json，外来请求拒绝', async () => {
  const home = await fakeHome(), dir = join(home, 'd');
  await mkdir(dir); await writeFile(join(dir, 'state.json'), JSON.stringify({ status: 'working', step: '读 a.docx', steps: 3, since: 1 }));
  const ok = fakeRes();
  await handleProgress({ url: '/agent-bridge/progress?token=x', headers: { host: '127.0.0.1:5000' }, socket: { remoteAddress: '127.0.0.1' } }, ok, dir);
  assert.equal(ok.code, 200); assert.equal(JSON.parse(ok.body).step, '读 a.docx');
  const bad = fakeRes();
  await handleProgress({ url: '/agent-bridge/progress', headers: { host: 'evil.com' } }, bad, dir);
  assert.equal(bad.code, 403);
  assert.equal(isLocalRequest({ headers: { host: 'localhost:1', origin: 'http://other:2' } }), false);
});

/** 极简假 React：把组件树展开成文字，检查各状态都能画出来、不抛异常。 */
function loadClient() {
  let factory;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => { }],
    useEffect: () => { },
  };
  const ctx = { window: { __ModuleLoader__: { load: (m) => { factory = m.factory; } }, location: { search: '' } }, console, document: { getElementById: () => true } };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url)), ctx);
  const mod = factory((n) => { if (n === 'react') return React; throw new Error(n); });
  const render = (node) => {
    if (node == null || node === false) return '';
    if (typeof node !== 'object') return String(node);
    if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }));
    return node.children.map(render).join('');
  };
  return { mod, render, h: React.createElement };
}
import { readFileSync } from 'node:fs';

test('client：进行中 / 有卡片 / 无卡片 / 出错 都能画', () => {
  const { mod, render, h } = loadClient();
  const args = JSON.stringify({ kind: 'review', cwd: '/p', task: '目标：复核采购合同\n更多' });
  const show = (props) => render(h(mod.AskClaudeRow, props));
  assert.match(show({ phase: 'start', block: { argsRaw: args } }), /进行中.*目标：复核采购合同/s);
  const result = { ok: true, kind: 'review', durationSec: 131, cwd: '/p', sessionId: 's1', filesChanged: ['/p/合同.docx'], permissionDenials: [],
    report: '正文第一行', card: parseCard('```card\n{"verdict":"改后能交","summary":"改了 1 处","changes":[{"where":"5.2","from":"30日","to":"三十日","why":"统一"}],"decisions":[{"question":"写进吗？","options":["写","不写"]}]}\n```').card };
  const out = show({ phase: 'result', block: { kind: 'result', call: { argsRaw: args }, content: [{ type: 'text', text: JSON.stringify(result) }] }, openFile: () => { } });
  for (const s of ['改后能交', '用时 2 分 11 秒', '30日', '三十日', '写进吗？', '合同.docx', '看 Claude 原话']) assert.ok(out.includes(s), s);
  const noCard = show({ phase: 'result', block: { kind: 'result', call: { argsRaw: args }, content: [{ type: 'text', text: JSON.stringify({ ...result, card: null }) }] } });
  assert.match(noCard, /完成.*正文第一行/s);
  const quota = show({ phase: 'result', block: { kind: 'result', call: { argsRaw: args }, content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'quota', message: 'x' }) }] } });
  assert.match(quota, /没派/);
  assert.match(show({ phase: 'result', block: { kind: 'result', content: [{ type: 'text', text: '不是 JSON' }] } }), /不是 JSON/);
});

test('client：对话节点只认 ask_claude，结果对得上，整轮级别不进折叠，渲染器能画', () => {
  const { mod, render, h } = loadClient();
  const def = mod.definition;
  assert.equal(def.match({ type: 'tool/call', data: { name: 'read', callId: 'x' } }), null);
  assert.equal(def.match({ type: 'tool/result', data: { message: { source: { callId: 'x' } } }, surfaceOp: 'append' }), null);
  const args = JSON.stringify({ kind: 'review', cwd: '/p', task: '目标：复核合同' });
  const callEv = { type: 'tool/call', seq: 7, data: { name: 'ask_claude', callId: 'c1', arguments: args } };
  assert.equal(JSON.stringify(def.match(callEv)), '{"id":"ab-c1","role":"start"}');
  const resEv = { type: 'tool/result', seq: 9, surfaceOp: 'append', data: { message: { source: { callId: 'c1' }, content: [{ type: 'text', text: JSON.stringify({ ok: true, kind: 'review', report: '好', card: null }) }] } } };
  assert.equal(JSON.stringify(def.match(resEv)), '{"id":"ab-c1","role":"update"}');
  let state = def.start({}, { event: callEv });
  const ctx = (st) => ({ key: 'k', id: 'ab-c1', start: { event: callEv, location: { kind: 'step' } }, state: st });
  let node = def.buildViewNode(ctx(state));
  assert.equal(node.groupTree, 'turn'); assert.equal(node.anchorSeq, 7); assert.equal(node.kind, 'agent-bridge-claude');
  assert.match(render(h(mod.ClaudeNode, { node })), /进行中.*目标：复核合同/s);
  state = def.update({ state }, { event: resEv });
  node = def.buildViewNode(ctx(state));
  assert.match(render(h(mod.ClaudeNode, { node })), /复核.*完成.*好/s);
});

test('client：ask_antigravity 画成 Antigravity 卡片，全文默认展开，没开/卡住有说法', () => {
  const { mod, render, h } = loadClient();
  const def = mod.definition;
  const args = JSON.stringify({ cwd: '/p', task: '给王老师写延期邮件\n材料' });
  const callEv = { type: 'tool/call', seq: 3, data: { name: 'ask_antigravity', callId: 'g1', arguments: args } };
  assert.equal(JSON.stringify(def.match(callEv)), '{"id":"ab-g1","role":"start"}');
  let state = def.start({}, { event: callEv });
  assert.equal(state.who, 'antigravity');
  const ctx = (st) => ({ key: 'k', id: 'ab-g1', start: { event: callEv, location: { kind: 'step' } }, state: st });
  const running = render(h(mod.ClaudeNode, { node: def.buildViewNode(ctx(state)) }));
  assert.match(running, /Antigravity.*写文本.*进行中.*给王老师写延期邮件/s); assert.ok(!running.includes('Claude'));
  const res = (v) => ({ type: 'tool/result', seq: 9, surfaceOp: 'append', data: { message: { source: { callId: 'g1' }, content: [{ type: 'text', text: JSON.stringify(v) }] } } });
  const done = def.update({ state }, { event: res({ ok: true, who: 'antigravity', durationSec: 40, report: '王老师您好：延期两天。', card: { verdict: '完成', tone: 'ok', summary: '写好了', changes: [], decisions: [] } }) });
  const out = render(h(mod.ClaudeNode, { node: def.buildViewNode(ctx(done)) }));
  for (const s of ['Antigravity', '写好了', '王老师您好：延期两天。', '复制全文', '收起 全文']) assert.ok(out.includes(s), s);
  const stalled = def.update({ state }, { event: res({ ok: false, code: 'stalled', message: 'x' }) });
  assert.match(render(h(mod.ClaudeNode, { node: def.buildViewNode(ctx(stalled)) })), /卡住了.*点批准/s);
});

test('client：run_code 里间接调 ask_antigravity（ptc-dispatch 事件）也画卡片', () => {
  const { mod, render, h } = loadClient();
  const def = mod.definition;
  const startEv = { type: 'tool/ptc-dispatch-start', seq: 270, data: { rootCallId: 'r1', subCallId: 'r1:ptc:1', name: 'ask_antigravity', arguments: { cwd: '/p', task: '给培训 PPT 发散一下' } } };
  assert.equal(JSON.stringify(def.match(startEv)), '{"id":"ab-r1:ptc:1","role":"start"}');
  const state = def.start({}, { event: startEv });
  assert.equal(state.who, 'antigravity');
  const endEv = { type: 'tool/ptc-dispatch', seq: 271, data: { rootCallId: 'r1', subCallId: 'r1:ptc:1', name: 'ask_antigravity', isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, who: 'antigravity', durationSec: 320, report: '四个新角度……', card: { verdict: '完成', tone: 'ok', summary: '给出 4 个新角度', changes: [], decisions: [{ question: '04 章怎么处理？', options: ['保留', '合并'] }] } }) }] } };
  assert.equal(JSON.stringify(def.match(endEv)), '{"id":"ab-r1:ptc:1","role":"update"}');
  const done = def.update({ state }, { event: endEv });
  const ctx = { key: 'k', id: 'ab-r1:ptc:1', start: { event: startEv, location: { kind: 'step' } }, state: done };
  const out = render(h(mod.ClaudeNode, { node: def.buildViewNode(ctx) }));
  for (const s of ['Antigravity', '给出 4 个新角度', '04 章怎么处理？']) assert.ok(out.includes(s), s);
  const running = render(h(mod.ClaudeNode, { node: def.buildViewNode({ ...ctx, state }) }));
  assert.match(running, /进行中.*给培训 PPT 发散一下/s);
  assert.equal(def.match({ type: 'tool/ptc-dispatch-start', data: { subCallId: 'x', name: 'bash' } }), null);
});

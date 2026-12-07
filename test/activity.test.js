import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveReport, activity, todayRuns, activeJob, report } from '../lib/activity.js';
import { askClaude, handleProgress } from '../lib/index.js';

const dataDir = async () => { const d = await mkdtemp(join(tmpdir(), 'abact-')); await mkdir(d, { recursive: true }); return d; };

test('saveReport：存全文，只留最近 N 份；report 只认数字 id', async () => {
  const d = await dataDir();
  for (const id of [1, 2, 3, 4]) await saveReport(d, id, { report: 'r' + id }, 3);
  assert.deepEqual((await readdir(join(d, 'reports'))).sort(), ['2.json', '3.json', '4.json']);
  assert.equal((await report(d, 4)).report, 'r4');
  assert.equal(await report(d, '../state'), null);
  assert.equal(await report(d, 1), null);
});

test('activity：两边正在做的、今天的记录（新的在前、旧记录当 dsh→Claude）、额度', async () => {
  const d = await dataDir(), now = Date.now();
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  await writeFile(join(d, 'state.json'), JSON.stringify({ status: 'working', kind: 'review', cwd: '/x/合同', task: '复核合同', step: '读 a.docx', steps: 3, since: now - 5000 }));
  await writeFile(join(d, 'dsh-job.json'), JSON.stringify({ status: 'working', kind: 'do', cwd: '/y', since: now - 60 * 60 * 1000 }));   // 卡死，不算
  await writeFile(join(d, 'runs.jsonl'), [
    { at: midnight.getTime() - 1000, kind: 'do', cwd: '/old', secs: 1, ok: true },                                  // 昨天
    { at: midnight.getTime() + 1000, kind: 'review', cwd: '/a', secs: 131, ok: true, files: 2 },                   // 旧格式
    { id: now - 2000, at: now - 2000, dir: 'claude->dsh', kind: 'do', cwd: '/b', task: '翻译', secs: 13, ok: true, files: 1 },
  ].map((x) => JSON.stringify(x)).join('\n') + '\nnot json\n');
  const v = await activity(d, async () => ({ known: true, fiveHourPct: 40, weekPct: 12 }), now);
  assert.equal(v.active.length, 1); assert.equal(v.active[0].who, 'claude'); assert.equal(v.active[0].step, '读 a.docx');
  assert.equal(v.runs.length, 2);
  assert.equal(v.runs[0].dir, 'claude->dsh'); assert.equal(v.runs[0].hasReport, true);
  assert.equal(v.runs[1].dir, 'dsh->claude'); assert.equal(v.runs[1].hasReport, false);
  assert.equal(v.usage.fiveHourPct, 40);
  assert.equal(activeJob({ status: 'idle' }, 'dsh'), null);
  assert.deepEqual(todayRuns(''), []);
});

test('路由：/activity、/report，外站拒绝', async () => {
  const d = await dataDir();
  await saveReport(d, 123, { report: '全文' });
  const call = async (url, host = '127.0.0.1:5000') => {
    let code, body; const res = { writeHead: (c) => { code = c; }, end: (b) => { body = JSON.parse(b); } };
    await handleProgress({ url, headers: { host }, socket: { remoteAddress: '127.0.0.1' } }, res, d, async () => null);
    return { code, body };
  };
  assert.equal((await call('/agent-bridge/activity')).body.ok, true);
  assert.equal((await call('/agent-bridge/report?id=123&token=x')).body.report.report, '全文');
  assert.equal((await call('/agent-bridge/report?id=9')).code, 404);
  assert.equal((await call('/agent-bridge/activity', 'evil.com')).code, 403);
});

test('askClaude：汇报全文存进 reports，runs 记 id/方向/任务', async () => {
  const home = await mkdtemp(join(tmpdir(), 'abact-home-')); await mkdir(join(home, 'proj'));
  const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
  const r = await askClaude({ kind: 'review', cwd: join(home, 'proj'), task: '目标：复核 a.txt 的格式。文件：' + join(home, 'proj/a.txt') }, { home, claudePath: FAKE, mcpJson: null });
  assert.equal(r.ok, true);
  const v = await activity(join(home, '.dsh/agent-bridge'), null);
  assert.equal(v.runs.length, 1); assert.equal(v.runs[0].dir, 'dsh->claude'); assert.match(v.runs[0].task, /复核 a\.txt/);
  const full = await report(join(home, '.dsh/agent-bridge'), v.runs[0].id);
  assert.equal(full.report, r.report); assert.equal(full.dir, 'dsh->claude');
});

/** 假 React：useState 可以预先排好要返回的值；useEffect 立即执行（测自动打开）。 */
function loadClient(states = []) {
  let factory;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: (v) => [states.length ? states.shift() : typeof v === 'function' ? v() : v, () => { }],
    useEffect: (fn) => { fn(); },
  };
  const ctx = { window: { __ModuleLoader__: { load: (m) => { factory = m.factory; } }, location: { search: '' } }, console, setInterval: () => 0, clearInterval: () => { }, fetch: () => new Promise(() => { }) };
  ctx.globalThis = ctx;
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url)), ctx);
  const mod = factory((n) => { if (n === 'react') return React; throw new Error(n); });
  const render = (node) => {
    if (node == null || node === false) return '';
    if (typeof node !== 'object') return String(node);
    if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }));
    return node.children.map(render).join('');
  };
  return { mod, render, h: React.createElement, states };
}

test('client：注册侧边栏类型、内容、导航页入口；派活开始自动打开一次', () => {
  const { mod, render, h } = loadClient();
  const got = { types: [], slots: [], shortcuts: [], opened: [] };
  const scope = (extra) => ({ effect: (fn) => fn(), inject: (_n, cb) => cb(scope({ shortcuts: { register: (s) => got.shortcuts.push(s) } })), ...extra });
  const ctx = {
    effect: (fn) => fn(),
    slots: { inject: (name, fn) => { got.slots.push(name); fn(); }, register: (o, C) => o },
    uiConversation: { events: { register: () => { } } },
    inject: (names, cb) => cb(scope({ sidebarRightTabs: { register: (d) => got.types.push(d) }, sidebarRight: { openTab: (k) => got.opened.push(k), commandTarget: () => 't', openTabFromTarget: (k) => got.opened.push('cmd:' + k) } })),
  };
  mod.apply(ctx);
  assert.equal(got.types[0].kind, 'agentBridgeActivity'); assert.equal(got.types[0].title(), '助手动态');
  assert.equal(got.types[0].guide[0].commandId, 'agentBridge.activity');
  assert.ok(got.slots.includes('sidebar.right.pane.tab'));
  assert.equal(got.shortcuts[0].id, 'agentBridge.activity');
  got.shortcuts[0].resolve({ target: {} }).run(); assert.deepEqual(got.opened, ['cmd:agentBridgeActivity']);
  const args = JSON.stringify({ kind: 'review', task: '目标：复核合同' });
  const node = { id: 'ab-c9', data: { argsRaw: args, result: null } };
  render(h(mod.ClaudeNode, { node })); render(h(mod.ClaudeNode, { node }));
  assert.deepEqual(got.opened, ['cmd:agentBridgeActivity', 'agentBridgeActivity']);   // 同一次只开一回
  assert.match(render(h(mod.ClaudeNode, { node })), /在侧边栏看进度/);
});

test('client：助手动态各状态都能画', () => {
  const now = Date.now();
  const v = {
    ok: true, now,
    active: [{ who: 'claude', kind: 'review', cwd: '/x/合同', task: '复核合同', step: '读 a.docx', steps: 3, since: now - 65000 }, { who: 'dsh', kind: 'do', cwd: '/y/翻译', task: '', step: '', steps: 0, since: now - 3000 }],
    runs: [{ id: 1, at: now, dir: 'claude->dsh', kind: 'do', cwd: '/b', task: '翻译要点', secs: 13, ok: true, files: 1, hasReport: true },
      { id: 2, at: now - 1000, dir: 'dsh->claude', kind: 'review', cwd: '/a', task: '', secs: 131, ok: false, code: 'timeout', files: 0, hasReport: false }],
    usage: { known: true, fiveHourPct: 92, weekPct: 14, fiveHourResetsAt: '11/17 21:00' },
    agUsage: { known: true, rows: [{ label: '5 小时', pct: 1, resetsAt: '11/18 2:46' }, { label: 'Argon 每周', pct: 57, resetsAt: '11/24 13:12' }] },
  };
  // state 顺序：v、err、open、allRuns、showQ
  let { mod, render, h } = loadClient([v, false, null, false, false]);
  const out = render(h(mod.ActivityTab, {}));
  for (const s of ['哦鲸鲸', 'Claude娘', '星喵', '干活中', '5h 92% · 周 14%', '5h 1% · 周 57%', '正在做', 'Claude 在复核', '已 1 分 5 秒', '正在：读 a.docx', 'dsh 在做（Claude 派的）', '今天派的活 · 2 次', 'Claude 派给 dsh · 翻译要点', '改 1', '让 Claude 复核 · a', '超时']) assert.ok(out.includes(s), s);
  assert.ok(!out.includes('11/17 21:00 重置'), '额度详情默认收起');
  ({ mod, render, h } = loadClient([v, false, null, false, true]));
  const q = render(h(mod.ActivityTab, {}));
  for (const s of ['92%', '11/17 21:00 重置', 'Antigravity 额度', 'Argon 每周', '57%', '11/24 13:12 重置']) assert.ok(q.includes(s), s);
  // 用户自己开的任务：等批准排最前、显示标题和项目；星喵那位显示等你批准
  const own = [{ who: 'antigravity', id: 'g1', state: 'waiting', title: '数一下 zshrc', cwd: '', since: now - 30000, at: now }, { who: 'claude', id: 'c1', state: 'working', title: '改合同第 3 条', cwd: '/u/合同', since: now - 125000, at: now }];
  ({ mod, render, h } = loadClient([{ ...v, active: [], own }, false, null, false, false]));
  const o = render(h(mod.ActivityTab, {}));
  for (const s of ['数一下 zshrc', '去批准', '等你批准', '改合同第 3 条', '合同 · 已 2 分']) assert.ok(o.includes(s), s);
  assert.ok(o.indexOf('数一下 zshrc') < o.indexOf('改合同第 3 条'));
  ({ mod, render, h } = loadClient([{ ...v, active: [], runs: [], usage: null }, false, null, false, true]));
  const empty = render(h(mod.ActivityTab, {}));
  for (const s of ['现在没人在忙', '今天还没派过活', '读不到 Claude 额度', '闲着']) assert.ok(empty.includes(s), s);
  ({ mod, render, h } = loadClient([{ ok: false, error: 'unknown path' }, false, null]));
  assert.match(render(h(mod.ActivityTab, {})), /后台还是旧版本/);
  ({ mod, render, h } = loadClient([null, true, null]));
  assert.match(render(h(mod.ActivityTab, {})), /连不上/);
  // 展开一条：Claude→dsh 的汇报、dsh→Claude 的卡片、找不到
  ({ mod, render, h } = loadClient([v, false, 1, false, false, { ok: true, report: 'dsh 的汇报全文', filesChanged: ['/b/en.md'] }]));
  assert.match(render(h(mod.ActivityTab, {})), /dsh 的汇报全文.*|改过的文件：en\.md/s);
  ({ mod, render, h } = loadClient([v, false, 2, false, false, null]));
  assert.match(render(h(mod.ActivityTab, {})), /还没存汇报全文/);
});

test('client：一张卡片几件要定，可以都选完一起发（2026-11-20 用户反馈）', () => {
  const card = { verdict: '改后能交', summary: 's', decisions: [{ question: '甲', options: ['A1', 'A2'] }, { question: '乙', options: ['B1'] }] };
  const raw = JSON.stringify({ ok: true, kind: 'review', report: 'r', card });
  const node = { id: 'ab-d1', data: { argsRaw: JSON.stringify({ kind: 'review', task: 't' }), result: { content: [{ type: 'text', text: raw }] } } };
  // 展开所有节点，按文字找按钮
  const tree = (n, out = []) => {
    if (n == null || typeof n !== 'object') return out;
    if (typeof n.type === 'function') return tree(n.type({ ...n.props, children: n.children }), out);
    out.push(n); n.children.forEach((c) => tree(c, out)); return out;
  };
  const drafts = [];
  const inputActions = { setDraft: (d) => drafts.push(d) };
  // state 顺序：open、copied、picks。已选了第一件 A2，再点第二件的 B1
  let { mod, h } = loadClient([false, false, { 0: { o: 'A2' } }]);
  let btn = tree(h(mod.ClaudeNode, { node, inputActions })).find((n) => n.type === 'button' && n.children.join('') === 'B1');
  btn.props.onClick();
  assert.equal(drafts.pop(), '关于"甲"：A2\n关于"乙"：B1');
  // 第二件选「我自己说」并写字：两件都在
  ({ mod, h } = loadClient([false, false, { 0: { o: 'A2' }, 1: { own: '' } }]));
  const ta = tree(h(mod.ClaudeNode, { node, inputActions })).find((n) => n.type === 'textarea');
  ta.props.onChange({ target: { value: '我看看再说' } });
  assert.equal(drafts.pop(), '关于"甲"：A2\n关于"乙"：我看看再说');
  // 再点已选的 A2 = 取消，只剩第二件
  ({ mod, h } = loadClient([false, false, { 0: { o: 'A2' }, 1: { o: 'B1' } }]));
  btn = tree(h(mod.ClaudeNode, { node, inputActions })).find((n) => n.type === 'button' && n.children.join('') === 'A2');
  btn.props.onClick();
  assert.equal(drafts.pop(), '关于"乙"：B1');
});

test('收工键：注册到输入框右侧；点一下填好收工指令并发送；没有 submit 只填不发', () => {
  const { mod, h } = loadClient();
  const slots = [];
  const scope = (extra) => ({ effect: (fn) => fn(), inject: (_n, cb) => cb(scope({ shortcuts: { register: () => { } } })), ...extra });
  mod.apply({ effect: (fn) => fn(), slots: { inject: (name, fn) => { slots.push(name); fn(); }, register: (o) => o },
    uiConversation: { events: { register: () => { } } },
    inject: (_n, cb) => cb(scope({ sidebarRightTabs: { register: () => { } }, sidebarRight: { openTab: () => { }, commandTarget: () => 't', openTabFromTarget: () => { } } })) });
  assert.ok(slots.includes('conversation.input.right'));
  assert.match(mod.WRAP_PROMPT, /skills\/wrap\/SKILL\.md/); assert.match(mod.WRAP_PROMPT, /NEXT\.md/);
  const calls = [];
  let btn = mod.WrapButton({ inputActions: { setDraft: (t) => calls.push(['draft', t]), submit: () => calls.push(['submit']) } });
  assert.equal(btn.type, 'button'); assert.equal(btn.children[0], '收工');
  btn.props.onClick();
  assert.deepEqual(calls.map((c) => c[0]), ['draft', 'submit']);
  calls.length = 0;
  btn = mod.WrapButton({ inputActions: { setDraft: (t) => calls.push(['draft', t]) } });
  btn.props.onClick();
  assert.deepEqual(calls.map((c) => c[0]), ['draft']);
  assert.equal(mod.WrapButton({}), null);
});

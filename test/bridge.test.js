import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromCache, fromRateEvent, freshest, gate, resolveCwd, askClaude, readUsage, buildTools, apply } from '../lib/index.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const H = 3600 * 1000;

async function fakeHome(cache) {
  const home = await mkdtemp(join(tmpdir(), 'agentbridge-'));
  await mkdir(join(home, 'proj'));
  if (cache) await writeFile(join(home, '.claude.json'), JSON.stringify({ cachedUsageUtilization: cache }));
  return home;
}
const cacheOf = (f, w, at, reset = new Date(at + 2 * H).toISOString()) => ({ fetchedAtMs: at, utilization: { five_hour: { utilization: f, resets_at: reset }, seven_day: { utilization: w, resets_at: reset } } });

test('额度：两种来源统一格式，取较新的', () => {
  const now = Date.now();
  const a = fromCache(cacheOf(64, 9, now - H));
  assert.equal(a.fiveHour.pct, 64); assert.equal(a.sevenDay.pct, 9);
  const b = fromRateEvent({ unifiedWindows: { five_hour: { utilization: 0.75, resetsAt: 1794469200 }, seven_day: { utilization: 0.1, resetsAt: 1795014000 } } }, now);
  assert.equal(b.fiveHour.pct, 75); assert.equal(b.fiveHour.resetsAt, 1794469200000);
  assert.equal(freshest(a, b), b); assert.equal(freshest(null, a), a); assert.equal(freshest(), null);
  assert.equal(fromCache(undefined), null);
});

test('闸门：≥90% 不派，过了重置时间不算，旧数据标出来', () => {
  const now = Date.now();
  assert.equal(gate(fromCache(cacheOf(64, 9, now)), now).ok, true);
  const g = gate(fromCache(cacheOf(91, 9, now)), now);
  assert.equal(g.ok, false); assert.match(g.note, /5 小时 91%/);
  assert.equal(gate(fromCache(cacheOf(20, 95, now)), now).ok, false);
  assert.equal(gate(fromCache(cacheOf(99, 9, now - 3 * H, new Date(now - H).toISOString())), now).ok, true);   // 已重置
  assert.equal(gate(fromCache(cacheOf(50, 9, now - H)), now).stale, true);
  assert.equal(gate(null).ok, true);
});

test('cwd：要具体的项目文件夹', async () => {
  const home = await fakeHome();
  assert.ok((await resolveCwd('~', home)).error);
  assert.ok((await resolveCwd('/', home)).error);
  assert.ok((await resolveCwd('proj', home)).error);
  assert.ok((await resolveCwd('~/nope', home)).error);
  assert.equal((await resolveCwd('~/proj/', home)).path, join(home, 'proj'));
});

test('askClaude：跑完拿到汇报、改过的文件、被拦的操作、新额度和状态文件', async () => {
  const home = await fakeHome(cacheOf(50, 9, Date.now() - H));
  const r = await askClaude({ kind: 'review', cwd: join(home, 'proj'), task: '目标：复核 a.txt 的格式。文件：' + join(home, 'proj/a.txt') }, { home, claudePath: FAKE });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.report, 'PROMPT_HAS_TASK=true');
  assert.equal(r.filesChanged.length, 1); assert.ok(r.filesChanged[0].endsWith(join(home, 'proj/a.txt')));   // macOS 临时目录前面可能多个 /private
  assert.equal(r.permissionDenials[0].tool, 'Bash');
  assert.equal(r.sessionId, 'sess-1');
  assert.deepEqual(r.usageAfter, { fiveHourPct: 42, weekPct: 10 });
  const u = await readUsage(home);
  assert.equal(u.source, 'ask_claude'); assert.equal(u.fiveHour.pct, 42);   // 比 ~/.claude.json 新，取它
  const st = JSON.parse(await readFile(join(home, '.dsh/agent-bridge/state.json'), 'utf8'));
  assert.equal(st.status, 'idle');
  assert.deepEqual(await readdir(join(home, '.dsh/agent-bridge/tmp')), []);   // 临时文件夹跑完删掉
  assert.match(await readFile(join(home, '.dsh/agent-bridge/runs.jsonl'), 'utf8'), /"kind":"review"/);
});

test('askClaude：额度闸门、任务单太短、崩溃、超时、取消', async () => {
  const home = await fakeHome(cacheOf(95, 9, Date.now()));
  const cwd = join(home, 'proj'), task = '目标：把 a.txt 改成正式格式，文件 /x/a.txt，已做初稿';
  assert.equal((await askClaude({ cwd, task }, { home, claudePath: FAKE })).code, 'quota');
  assert.equal((await askClaude({ cwd, task: '改一下' }, { home, claudePath: FAKE })).code, 'bad-task');

  const home2 = await fakeHome(cacheOf(10, 9, Date.now()));
  const cwd2 = join(home2, 'proj');
  process.env.FAKE_MODE = 'crash';
  assert.equal((await askClaude({ cwd: cwd2, task }, { home: home2, claudePath: FAKE })).code, 'no-result');
  process.env.FAKE_MODE = 'hang';
  assert.equal((await askClaude({ cwd: cwd2, task }, { home: home2, claudePath: FAKE, timeoutMs: 500 })).code, 'timeout');
  const ac = new AbortController(); setTimeout(() => ac.abort(), 300);
  assert.equal((await askClaude({ cwd: cwd2, task }, { home: home2, claudePath: FAKE, signal: ac.signal })).code, 'canceled');
  delete process.env.FAKE_MODE;
  const st = JSON.parse(await readFile(join(home2, '.dsh/agent-bridge/state.json'), 'utf8'));
  assert.equal(st.status, 'idle');
});

test('注册三个工具；antigravity:false 时只有两个', () => {
  const reg = [];
  apply({ effect: (fn) => fn(), tools: { register: (t) => { reg.push(t.name); return () => { }; } } }, {});
  assert.deepEqual(reg, ['ask_claude', 'claude_usage', 'ask_antigravity']);
  assert.deepEqual(buildTools({}, { antigravity: false }).map((t) => t.name), ['ask_claude', 'claude_usage']);
  const [ask] = buildTools({}, { timeoutMinutes: 10 });
  assert.equal(ask.timeoutMs, 11 * 60 * 1000);
});

test('MCP：只带用户自己配的（全局 + 本项目 + .mcp.json），读不到就不加 strict', async () => {
  const { userMcpConfig, claudeArgs } = await import('../lib/index.js');
  const home = await fakeHome(), cwd = join(home, 'proj');
  assert.equal(await userMcpConfig(home, cwd), null);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { docx: { command: 'd' } }, projects: { [cwd]: { mcpServers: { p: { command: 'p' } } } } }));
  await writeFile(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'l' } } }));
  const j = await userMcpConfig(home, cwd);
  assert.deepEqual(Object.keys(JSON.parse(j).mcpServers).sort(), ['docx', 'local', 'p']);
  const a = claudeArgs('/t', j);
  assert.ok(a.includes('--strict-mcp-config')); assert.equal(a[a.indexOf('--mcp-config') + 1], j);
  assert.ok(!claudeArgs('/t', null).includes('--strict-mcp-config'));
});

test('claudeArgs：点名强度才带 --effort', async () => {
  const { claudeArgs } = await import('../lib/index.js');
  const a = claudeArgs('/t', null, 'max');
  assert.equal(a[a.indexOf('--effort') + 1], 'max');
  assert.ok(!claudeArgs('/t', null).includes('--effort'));
  assert.ok(!claudeArgs('/t', null, 'huge').includes('--effort'));
});

test('askClaude：model=fable 走 key 文件、带 --model、不过订阅额度闸门、不写 usage.json', async () => {
  const home = await fakeHome(cacheOf(95, 9, Date.now()));   // 订阅额度 95%，平时会被拦
  const cwd = join(home, 'proj'), task = '目标：把 a.txt 改成正式格式，文件 /x/a.txt，已做初稿';
  assert.equal((await askClaude({ cwd, task, model: 'fable' }, { home, claudePath: FAKE })).code, 'no-fable-key');
  await mkdir(join(home, '.config/claude-fable'), { recursive: true });
  await writeFile(join(home, '.config/claude-fable/key'), 'sk-test\n');
  process.env.FAKE_MODE = 'fable';
  try {
    const r = await askClaude({ cwd, task, model: 'fable' }, { home, claudePath: FAKE });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.report, 'MODEL=claude-fable-5-2 KEY=sk-test');
    assert.equal(r.costUsd, 0.23);
    assert.equal(r.model, 'claude-fable-5-2');
    await assert.rejects(readFile(join(home, '.dsh/agent-bridge/usage.json'), 'utf8'));
    assert.match(await readFile(join(home, '.dsh/agent-bridge/runs.jsonl'), 'utf8'), /"model":"fable"/);
  } finally { delete process.env.FAKE_MODE; }
});

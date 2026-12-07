import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askAntigravity, readTranscript, readHub, buildAgPrompt } from '../lib/antigravity.js';

const task = '给王老师写一封邮件，说明论文初稿要晚两天交。材料：原定 11-20 交，因数据补跑延到 11-22。';
const row = (i, type, extra = {}) => JSON.stringify({ step_index: String(i), source: 'MODEL', type, status: 'DONE', created_at: '2026-11-17T09:00:00Z', ...extra });

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'ag-'));
  const agDir = join(home, '.gemini/antigravity');
  await mkdir(join(home, 'proj')); await mkdir(join(agDir, 'daemon'), { recursive: true });
  await writeFile(join(agDir, 'daemon/hub_1.json'), JSON.stringify({ pid: 1, httpPort: 5555, csrfToken: 'tok' }));
  return { home, agDir };
}

/** 假 agentapi：返回对话 id，按 script 依次写对话记录。 */
function fakeSpawn(agDir, script, seen = {}) {
  return (cmd, args, o) => {
    seen.args = args; seen.env = o.env;
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const id = 'conv-1', file = join(agDir, 'brain', id, '.system_generated/logs/transcript_full.jsonl');
    setImmediate(async () => {
      child.stdout.emit('data', JSON.stringify({ response: { newConversation: { prompt: 'x', conversationId: id } } }));
      child.emit('close', 0);
      await mkdir(join(agDir, 'brain', id, '.system_generated/logs'), { recursive: true });
      for (const rows of script) { await writeFile(file, rows.join('\n') + '\n'); await new Promise((r) => setTimeout(r, 15)); }
    });
    return child;
  };
}
const fast = { pollMs: 5, isAlive: () => true };

test('readTranscript：不带工具调用的最后一条回复才算做完', () => {
  assert.equal(readTranscript('').done, false);
  const going = readTranscript([row(0, 'USER_INPUT', { content: 'q' }), row(1, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'read_file', args: { Path: '"/a/b.md"' } }] })].join('\n'));
  assert.equal(going.done, false); assert.equal(going.pendingTool, true); assert.equal(going.step, '读 b.md');
  const done = readTranscript([row(0, 'USER_INPUT'), row(1, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'x' }] }), row(2, 'GENERIC', { content: 'r' }), row(3, 'PLANNER_RESPONSE', { content: '成品' })].join('\n'));
  assert.equal(done.done, true); assert.equal(done.text, '成品');
});

test('readHub：找活着的 hub，没开返回 null', async () => {
  const { agDir } = await setup();
  assert.deepEqual(await readHub(agDir, () => true), { address: '127.0.0.1:5555', csrf: 'tok' });
  assert.equal(await readHub(agDir, () => false), null);
  assert.equal(await readHub(join(agDir, 'nope')), null);
});

test('askAntigravity：拿到全文和卡片，环境变量和提示词带上，记进 runs.jsonl', async () => {
  const { home, agDir } = await setup(), seen = {};
  const final = '王老师您好：\n……\n```card\n{"verdict":"完成","summary":"写好了延期邮件","decisions":[]}\n```';
  const script = [[row(0, 'USER_INPUT')], [row(0, 'USER_INPUT'), row(1, 'PLANNER_RESPONSE', { content: final })]];
  const r = await askAntigravity({ cwd: join(home, 'proj'), task }, { home, ...fast, spawnFn: fakeSpawn(agDir, script, seen), agentapi: 'agentapi' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.who, 'antigravity'); assert.equal(r.conversationId, 'conv-1');
  assert.equal(r.report, '王老师您好：\n……'); assert.equal(r.card.summary, '写好了延期邮件');
  assert.equal(seen.env.ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:5555'); assert.equal(seen.env.ANTIGRAVITY_CSRF_TOKEN, 'tok');
  assert.equal(seen.args[0], 'new-conversation'); assert.match(seen.args.at(-1), /不要写文件[\s\S]*---- 任务单 ----\n给王老师/);
  assert.match(await readFile(join(home, '.dsh/agent-bridge/runs.jsonl'), 'utf8'), /"dir":"dsh->antigravity"/);
  assert.equal(JSON.parse(await readFile(join(home, '.dsh/agent-bridge/ag-job.json'), 'utf8')).status, 'idle');
});

test('askAntigravity：卡在等批准时报 stalled；没开、任务单太短时直接拒', async () => {
  const { home, agDir } = await setup(), cwd = join(home, 'proj');
  const script = [[row(0, 'USER_INPUT'), row(1, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'read_file', args: { Path: '"/x/a.docx"' } }] })]];
  const r = await askAntigravity({ cwd, task }, { home, ...fast, stallMs: 80, spawnFn: fakeSpawn(agDir, script), agentapi: 'agentapi' });
  assert.equal(r.code, 'stalled'); assert.match(r.message, /读 a\.docx/);
  assert.equal((await askAntigravity({ cwd, task }, { home, isAlive: () => false })).code, 'not-running');
  assert.equal((await askAntigravity({ cwd, task: '太短' }, { home })).code, 'bad-task');
  assert.match(buildAgPrompt('t'), /```card/);
});

test('quotaRows / agUsage：只要 Gemini 组，用量 = 1 - 剩余，5 小时在前，过了重置按 0', async () => {
  const { quotaRows, agUsage } = await import('../lib/antigravity.js');
  const now = Date.parse('2026-11-17T17:00:00Z');
  const resp = { groups: [
    { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.96, resetTime: '2026-11-24T05:12:31Z' }, { window: '5h', remainingFraction: 0.99, resetTime: '2026-11-17T18:46:58Z' }] },
    { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.1, resetTime: '2026-11-17T22:00:00Z' }] },
    { displayName: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingFraction: 0.43, resetTime: '2026-11-16T00:00:00Z' }] },
  ] };
  assert.deepEqual(quotaRows(resp, now).map((r) => [r.label, r.pct]), [['5 小时', 1], ['每周', 4], ['Argon 每周', 0]]);
  const { agDir } = await setup();
  let hit = null;
  const v = await agUsage({ agDir, isAlive: () => true, noCache: true, fetchFn: async (url, o) => { hit = [url, o.headers['x-codeium-csrf-token']]; return { json: async () => ({ response: resp }) }; } });
  assert.equal(v.known, true); assert.equal(v.rows.length, 3);
  assert.deepEqual(hit, ['http://127.0.0.1:5555/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', 'tok']);
  assert.equal((await agUsage({ agDir, isAlive: () => false, noCache: true })).known, false);
});

// ---------------- 命令行版 agy（2026-11-23） ----------------
const ev = (o) => JSON.stringify(o) + '\n';
/** 假 agy：按 lines 依次吐 stream-json，最后以 code 退出；hang=true 时不退出（测卡住/取消）。 */
function fakeAgy(lines, seen = {}, { code = 0, hang = false, stderr = '' } = {}) {
  return (cmd, args, o) => {
    seen.cmd = cmd; seen.args = args; seen.cwd = o.cwd;
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { seen.killed = true; setImmediate(() => child.emit('close', null)); };
    setImmediate(async () => {
      for (const l of lines) { child.stdout.emit('data', l); await new Promise((r) => setTimeout(r, 5)); }
      if (stderr) child.stderr.emit('data', stderr);
      if (!hang) child.emit('close', code);
    });
    return child;
  };
}

test('askAntigravity（agy）：有 agy 就走命令行，带工作目录/桌面/stream-json，拿到全文和卡片', async () => {
  const { home } = await setup(), seen = {}, cwd = join(home, 'proj');
  const final = '王老师您好：\n……\n```card\n{"verdict":"完成","summary":"写好了","decisions":[]}\n```';
  const lines = [
    ev({ event: 'init', conversation_id: 'cli-1', init: { cwd } }),
    ev({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: { Path: '/Users/x/Desktop/a.md' } } } }),
    // 一行拆成两块送，测拼行
    ev({ event: 'result', result: { conversation_id: 'cli-1', status: 'SUCCESS', response: final } }).slice(0, 30),
    ev({ event: 'result', result: { conversation_id: 'cli-1', status: 'SUCCESS', response: final } }).slice(30),
  ];
  const r = await askAntigravity({ cwd, task }, { home, ...fast, agy: process.execPath, spawnFn: fakeAgy(lines, seen) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.conversationId, 'cli-1'); assert.equal(r.report, '王老师您好：\n……'); assert.equal(r.card.summary, '写好了');
  assert.equal(seen.cmd, process.execPath); assert.equal(seen.cwd, cwd); assert.equal(seen.args[0], '-p');
  assert.match(seen.args[1], /---- 任务单 ----\n给王老师/);
  assert.deepEqual(seen.args.slice(2, 4), ['--output-format', 'stream-json']);
  assert.ok(seen.args.includes('--add-dir') && seen.args.includes(join(home, 'Desktop')));
  assert.equal(JSON.parse(await readFile(join(home, '.dsh/agent-bridge/ag-job.json'), 'utf8')).status, 'idle');
});

test('askAntigravity（agy）：没动静报 stalled 并杀进程；取消能停；失败/没登录给出 code', async () => {
  const { home } = await setup(), cwd = join(home, 'proj');
  let seen = {};
  let r = await askAntigravity({ cwd, task }, { home, ...fast, stallMs: 60, agy: process.execPath, spawnFn: fakeAgy([ev({ event: 'init', conversation_id: 'c' })], seen, { hang: true }) });
  assert.equal(r.code, 'stalled'); assert.equal(seen.killed, true);
  seen = {}; const ac = new AbortController(); setTimeout(() => ac.abort(), 30);
  r = await askAntigravity({ cwd, task }, { home, ...fast, signal: ac.signal, agy: process.execPath, spawnFn: fakeAgy([], seen, { hang: true }) });
  assert.equal(r.code, 'canceled'); assert.equal(seen.killed, true);
  r = await askAntigravity({ cwd, task }, { home, ...fast, agy: process.execPath, spawnFn: fakeAgy([ev({ event: 'result', result: { status: 'ERROR', error: { message: 'quota exhausted' } } })], {}, { code: 1 }) });
  assert.equal(r.code, 'antigravity-error'); assert.match(r.message, /quota/);
  r = await askAntigravity({ cwd, task }, { home, ...fast, agy: process.execPath, spawnFn: fakeAgy([], {}, { code: 1, stderr: 'Error: authentication required, please login' }) });
  assert.equal(r.code, 'not-logged-in');
});

test('cliModelFor：carbon → Gemini 4 Carbon (High)，不填走设置/默认', async () => {
  const { cliModelFor } = await import('../lib/antigravity.js');
  assert.equal(cliModelFor('carbon'), 'gemini-4-carbon-high');
  assert.equal(cliModelFor('Carbon', { carbonModel: 'gemini-4-carbon-medium' }), 'gemini-4-carbon-medium');
  assert.equal(cliModelFor(undefined), undefined);
  assert.equal(cliModelFor('neon', { cliModel: 'gemini-4-neon-xhigh' }), 'gemini-4-neon-xhigh');
});

test('cliModelFor：effort 只换这一次的档位，Carbon 没有 xhigh 退到 high', async () => {
  const { cliModelFor } = await import('../lib/antigravity.js');
  assert.equal(cliModelFor(undefined, {}, 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(cliModelFor('neon', { cliModel: 'gemini-4-neon-high' }, 'low'), 'gemini-4-neon-low');
  assert.equal(cliModelFor('carbon', {}, 'medium'), 'gemini-4-carbon-medium');
  assert.equal(cliModelFor('carbon', {}, 'xhigh'), 'gemini-4-carbon-high');
  assert.equal(cliModelFor(undefined, {}, 'bogus'), undefined);
});

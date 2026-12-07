import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTail, claudeState, claudeSessions, agSessions, dispatchedAg, vscodeFolderFor } from '../lib/presence.js';

const L = (...xs) => xs.map((x) => JSON.stringify(x)).join('\n') + '\n';

test('parseTail：最后一条主会话、entrypoint、标题、本轮提问时间（跳过命令和工具结果）', () => {
  const t = L(
    { type: 'ai-title', aiTitle: '旧标题' },
    { type: 'user', entrypoint: 'claude-vscode', timestamp: '2026-11-18T10:00:00Z', message: { content: [{ type: 'text', text: '改合同' }] } },
    { type: 'ai-title', aiTitle: '改合同第 3 条' },
    { type: 'assistant', message: { stop_reason: 'tool_use' } },
    { type: 'user', timestamp: '2026-11-18T10:01:00Z', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'user', timestamp: '2026-11-18T10:02:00Z', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'assistant', isSidechain: true, message: { stop_reason: 'end_turn' } });
  const p = parseTail(t);
  assert.equal(p.entrypoint, 'claude-vscode');
  assert.equal(p.title, '改合同第 3 条');
  assert.equal(p.turnAt, Date.parse('2026-11-18T10:00:00Z'));
  assert.equal(p.entry.message.content, '<command-name>/clear</command-name>');
});

test('claudeState：同 Claude娘（停在 tool_use 25 秒算等批准，end_turn 2 分钟内算刚做完）', () => {
  const now = 1e12;
  assert.equal(claudeState({ type: 'assistant', message: { stop_reason: 'tool_use' } }, now - 5000, now), 'working');
  assert.equal(claudeState({ type: 'assistant', message: { stop_reason: 'tool_use' } }, now - 30000, now), 'waiting');
  assert.equal(claudeState({ type: 'assistant', message: { stop_reason: 'end_turn' } }, now - 60000, now), 'done');
  assert.equal(claudeState({ type: 'assistant', message: { stop_reason: 'end_turn' } }, now - 200000, now), 'idle');
  assert.equal(claudeState({ type: 'user', message: { content: 'hi' } }, now - 20 * 60000, now), 'idle');
});

test('claudeSessions：跳过 ask_claude 派的（sdk-cli）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'abpres-')), dir = join(home, '.claude', 'projects', '-p');
  await mkdir(dir, { recursive: true });
  const now = Date.now(), ts = new Date(now - 60000).toISOString();
  await writeFile(join(dir, 'mine.jsonl'), L({ type: 'user', entrypoint: 'claude-vscode', cwd: '/u/合同', timestamp: ts, message: { content: '改' } }, { type: 'assistant', message: { stop_reason: 'tool_use' } }));
  await writeFile(join(dir, 'bot.jsonl'), L({ type: 'user', entrypoint: 'sdk-cli', timestamp: ts, message: { content: '派的' } }));
  await utimes(join(dir, 'mine.jsonl'), new Date(now - 40000), new Date(now - 40000));
  const s = await claudeSessions(home, now);
  assert.equal(s.length, 1);
  assert.deepEqual([s[0].id, s[0].state, s[0].cwd, s[0].since], ['mine', 'waiting', '/u/合同', Date.parse(ts)]);
});

test('agSessions：在跑 / 等批准（最后一步 9）/ 刚做完；跳过子代理、派过的、标题 dsh：开头的', async () => {
  const now = Date.now(), t = Math.floor(now / 1000);
  const rows = [
    { id: 'a', title: '数 zshrc', status: 'CASCADE_RUN_STATUS_RUNNING', parent: '', t },
    { id: 'b', title: '写邮件', status: 'CASCADE_RUN_STATUS_RUNNING', parent: '', t },
    { id: 'sub', title: '分身', status: 'CASCADE_RUN_STATUS_RUNNING', parent: 'b', t },
    { id: 'd', title: '派的', status: 'CASCADE_RUN_STATUS_RUNNING', parent: '', t },
    { id: 'e', title: 'dsh：润色', status: 'CASCADE_RUN_STATUS_RUNNING', parent: '', t },
  ];
  const q = async (db, sql) => (db.endsWith('conversation_summaries.db') ? rows : db.endsWith('/a.db') ? [{ status: 9 }] : [{ status: 2 }]);
  const s = await agSessions('/ag', new Set(['d']), now, q);
  assert.deepEqual(s.map((x) => [x.id, x.state, x.subs]), [['a', 'waiting', 0], ['b', 'working', 1]]);
  rows[1].status = 'CASCADE_RUN_STATUS_IDLE';   // b 停了 → 刚做完
  assert.deepEqual((await agSessions('/ag', new Set(['d']), now + 1000, q)).map((x) => [x.id, x.state]), [['a', 'waiting'], ['b', 'done']]);
});

test('dispatchedAg：runs.jsonl 的 sessionId + 在跑的 ag-job 对话', async () => {
  const d = await mkdtemp(join(tmpdir(), 'abpres-'));
  await writeFile(join(d, 'runs.jsonl'), L({ dir: 'dsh->antigravity', sessionId: 'x1' }, { dir: 'dsh->claude', sessionId: 'c1' }));
  await writeFile(join(d, 'ag-job.json'), JSON.stringify({ status: 'working', conversationId: 'x2' }));
  assert.deepEqual([...await dispatchedAg(d)].sort(), ['x1', 'x2']);
});

test('vscodeFolderFor：取包含 cwd 的最长窗口文件夹，过期登记不算', async () => {
  const d = await mkdtemp(join(tmpdir(), 'abwin-')), now = Date.now();
  await writeFile(join(d, 'win-1'), JSON.stringify({ folders: ['/u', '/u/合同'], t: now }));
  await writeFile(join(d, 'win-2'), JSON.stringify({ folders: ['/u/合同/甲'], t: now - 120000 }));
  assert.equal(await vscodeFolderFor('/u/合同/甲/a', d, now), '/u/合同');
  assert.equal(await vscodeFolderFor('/v', d, now), '');
});

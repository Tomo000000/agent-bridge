import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseReviews, reviewedAt, scanDeliverables, staleDeliverables, reminderText, createReviewGuard, sessionIdOf, cwdOf } from '../lib/review-guard.js';

const H = 3600 * 1000;

test('parseReviews 只认成功的复核，截止时间 = 开始 + 用时', () => {
  const runs = [
    { at: 1000, kind: 'review', cwd: '/p/a', secs: 100, ok: true },
    { at: 2000, kind: 'do', cwd: '/p/a', secs: 5, ok: true },
    { at: 3000, kind: 'review', cwd: '/p/b', secs: 5, ok: false },
    'not json',
  ].map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n');
  assert.deepEqual(parseReviews(runs), [{ cwd: '/p/a', until: 101000 }]);
});

test('复核覆盖 cwd 下的子文件夹，不覆盖同名前缀的兄弟文件夹', () => {
  const rv = [{ cwd: '/p/工作/ClientA', until: 50 }];
  assert.equal(reviewedAt('/p/工作/ClientA/两份采购合同/x.docx', rv), 50);
  assert.equal(reviewedAt('/p/工作/ClientA2/x.docx', rv), 0);
  assert.equal(reviewedAt('/p/工作/y.docx', rv), 0);
});

test('复核后改过 / 从没复核的算待复核；复核中 Claude 自己改的不算', () => {
  const rv = [{ cwd: '/p', until: 10 * H }];
  const s = staleDeliverables([
    { path: '/p/a.docx', mtime: 9 * H },            // 复核前改的
    { path: '/p/b.docx', mtime: 10 * H + 2000 },    // 复核结束时 Claude 刚改的（在宽限内）
    { path: '/p/c.docx', mtime: 11 * H },           // 复核后又改了
    { path: '/q/d.docx', mtime: 5 * H },            // 从没复核
  ], rv);
  assert.deepEqual(s.map((f) => f.path), ['/p/c.docx', '/q/d.docx']);
  const t = reminderText(s, '/p');
  assert.match(t, /c\.docx/);
  assert.match(t, /从没经 Claude 复核/);
  assert.match(t, /ask_claude/);
  assert.equal(reminderText([], '/p'), '');
});

test('扫描：只要近期的交付文件，跳过隐藏目录和 Word 临时文件；guard 读 runs.jsonl 并缓存', async () => {
  const home = await mkdtemp(join(tmpdir(), 'rg-'));
  try {
    const proj = join(home, 'Desktop', '项目'), data = join(home, '.dsh', 'agent-bridge');
    await mkdir(join(proj, '复核'), { recursive: true }); await mkdir(join(proj, '.backup'), { recursive: true }); await mkdir(data, { recursive: true });
    for (const f of ['合同 v2.docx', '复核/报价.xlsx', '.backup/旧.docx', '~$合同 v2.docx', '说明.txt', '旧合同.pdf']) await writeFile(join(proj, f), 'x');
    const now = Date.now();
    await utimes(join(proj, '旧合同.pdf'), (now - 30 * 24 * H) / 1000, (now - 30 * 24 * H) / 1000);
    const names = scanDeliverables(proj, now).map((f) => f.path.slice(proj.length + 1)).sort();
    assert.deepEqual(names, ['合同 v2.docx', '复核/报价.xlsx']);

    let clock = now;
    const guard = createReviewGuard({ home, dataDir: data, now: () => clock });
    assert.match(guard(proj), /合同 v2\.docx/);
    assert.equal(guard(home), '', '主目录不提醒');
    assert.equal(guard('/etc'), '', '主目录外不提醒');
    // 刚复核过整个项目 → 缓存过期后不再提醒
    await writeFile(join(data, 'runs.jsonl'), JSON.stringify({ at: now + 1000, kind: 'review', cwd: proj, secs: 60, ok: true }) + '\n');
    assert.match(guard(proj), /合同/, '缓存期内不变');
    clock = now + 20000;
    assert.ok(!guard(proj).includes('Claude 复核状态'), '复核过就不再提醒复核');
    assert.match(guard(proj), /最新版本/, '最新版提醒一直在');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('从组装上下文里找会话 id 和文件夹', () => {
  assert.equal(sessionIdOf({ agent: { session: { header: { id: 's1' } } } }), 's1');
  assert.equal(sessionIdOf({ session: { id: 's2' } }), 's2');
  assert.equal(sessionIdOf(null), undefined);
  assert.equal(cwdOf({ agent: { session: { header: { cwd: '/p' } } } }), '/p');
  assert.equal(cwdOf({}), undefined);
});

import { staleRedlines, versionText } from '../lib/review-guard.js';

test('最新版提醒：列出最新的 Word 文件；redline 比同名正文旧要标出来', () => {
  const d = '/p/论文/01 当前稿';
  const files = [
    { path: `${d}/20261125 Third Draft.docx`, mtime: 10 * H },
    { path: `${d}/20261125 Third Draft (redline).docx`, mtime: 8 * H },
    { path: `${d}/合同修订稿.docx`, mtime: 5 * H },
    { path: `${d}/合同.docx`, mtime: 4 * H },          // 正文比修订稿旧：不报
    { path: `/p/论文/别处/20261125 Third Draft.docx`, mtime: 11 * H }, // 别的文件夹：不配对
    { path: `${d}/x.pdf`, mtime: 12 * H },
  ];
  const s = staleRedlines(files);
  assert.equal(s.length, 1);
  assert.match(s[0].redline.path, /redline/);
  const t = versionText(files, '/p/论文');
  assert.match(t, /最新版本/);
  assert.match(t, /别处\/20261125 Third Draft\.docx/);
  assert.ok(!t.includes('x.pdf'));
  assert.match(t, /⚠ 01 当前稿\/20261125 Third Draft \(redline\)\.docx/);
  assert.equal(versionText([{ path: '/p/a.pdf', mtime: 1 }], '/p'), '');
});

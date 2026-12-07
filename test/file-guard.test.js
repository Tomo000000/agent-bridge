import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync, mkdirSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileGuard, appendNotice, scanOffice } from '../lib/file-guard.js';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'fg-'));
  const proj = join(home, 'Desktop', '工作', '内部培训');
  mkdirSync(proj, { recursive: true });
  let clock = Date.now();
  const guard = createFileGuard({ home, now: () => clock });
  return { home, proj, guard, tick: (ms = 2000) => (clock += ms), root: join(home, 'Desktop', '工作') };
}
const touch = (p, text, t) => { writeFileSync(p, text); if (t) utimesSync(p, t / 1000, t / 1000); };

test('dsh 重建盖掉用户刚保存的版本 → 还原用户版、dsh 版挪到旁边、给出说明', async () => {
  const { proj, guard, root } = setup();
  const ppt = join(proj, '讲稿版.pptx');
  // 第一轮：dsh 生成
  await guard(root, async () => touch(ppt, 'dsh v1'));
  // 用户在 PowerPoint 里改了保存
  touch(ppt, 'dsh v1 + 用户改的标题', Date.now() + 5000);
  // 第二轮：dsh 又跑脚本重建
  const { result, notice } = await guard(root, async () => { touch(ppt, 'dsh v2'); return { content: [{ type: 'text', text: 'saved' }] }; });
  assert.equal(readFileSync(ppt, 'utf8'), 'dsh v1 + 用户改的标题');
  const side = readdirSync(proj).find((n) => n.includes('-dsh新版-'));
  assert.ok(side, '旁边应有 dsh 新版');
  assert.equal(readFileSync(join(proj, side), 'utf8'), 'dsh v2');
  const bk = readdirSync(join(proj, '.backup')).find((n) => n.startsWith('用户版-'));
  assert.equal(readFileSync(join(proj, '.backup', bk), 'utf8'), 'dsh v1 + 用户改的标题');
  assert.match(notice, /文件保护/);
  assert.match(notice, /讲稿版\.pptx/);
  const out = appendNotice(result, notice);
  assert.equal(out.content.length, 2);
});

test('dsh 改自己刚写的文件不拦', async () => {
  const { proj, guard, root } = setup();
  const ppt = join(proj, 'a.pptx');
  await guard(root, async () => touch(ppt, 'v1'));
  const { notice } = await guard(root, async () => touch(ppt, 'v2 longer'));
  assert.equal(notice, '');
  assert.equal(readFileSync(ppt, 'utf8'), 'v2 longer');
});

test('同一个用户版只拦一次：并完再写放行', async () => {
  const { proj, guard, root } = setup();
  const ppt = join(proj, 'a.pptx');
  await guard(root, async () => touch(ppt, 'v1'));
  touch(ppt, 'user edit', Date.now() + 5000);
  const r1 = await guard(root, async () => touch(ppt, 'v2'));
  assert.notEqual(r1.notice, '');
  const r2 = await guard(root, async () => touch(ppt, 'v3 merged'));
  assert.equal(r2.notice, '');
  assert.equal(readFileSync(ppt, 'utf8'), 'v3 merged');
});

test('用户再改一次又会拦', async () => {
  const { proj, guard, root } = setup();
  const ppt = join(proj, 'a.pptx');
  await guard(root, async () => touch(ppt, 'v1'));
  touch(ppt, 'user 1', Date.now() + 5000);
  await guard(root, async () => touch(ppt, 'v2'));
  await guard(root, async () => touch(ppt, 'v3'));
  touch(ppt, 'user 2!', Date.now() + 9000);
  const r = await guard(root, async () => touch(ppt, 'v4'));
  assert.notEqual(r.notice, '');
  assert.equal(readFileSync(ppt, 'utf8'), 'user 2!');
});

test('第一次见到的近期文件（客户原件）被删或改名 → 撤回', async () => {
  const { proj, guard, root } = setup();
  const doc = join(proj, '客户原件.docx');
  touch(doc, 'client');
  const { notice } = await guard(root, async () => renameSync(doc, join(proj, 'x.docx')));
  assert.equal(readFileSync(doc, 'utf8'), 'client');
  assert.match(notice, /删掉\/改名/);
});

test('新建文件、非 Office 文件、.backup 里的文件不管', async () => {
  const { proj, guard, root } = setup();
  touch(join(proj, 'old.docx'), 'user');
  const { notice } = await guard(root, async () => {
    touch(join(proj, 'new.docx'), 'n');
    touch(join(proj, 'gen.py'), 'print()');
    mkdirSync(join(proj, '.backup'), { recursive: true });
    touch(join(proj, '.backup', 'b.docx'), 'b');
  });
  assert.equal(notice, '');
  assert.ok(!scanOffice(root).has(join(proj, '.backup', 'b.docx')));
});

test('超过 7 天没动的用户文件不做快照（不拦）', async () => {
  const { proj, guard, root } = setup();
  const doc = join(proj, 'old.docx');
  touch(doc, 'old', Date.now() - 10 * 24 * 3600 * 1000);
  const { notice } = await guard(root, async () => touch(doc, 'new'));
  assert.equal(notice, '');
});

test('会话文件夹是主目录或在主目录外时不扫', async () => {
  const { home, guard } = setup();
  let ran = false;
  const r = await guard(home, async () => { ran = true; return 1; });
  assert.ok(ran); assert.equal(r.result, 1); assert.equal(r.notice, '');
});

test('只读工具名跳过', () => {
  const { guard } = setup();
  assert.ok(guard.isReadonly('read'));
  assert.ok(guard.isReadonly('read_image'));
  assert.ok(!guard.isReadonly('bash'));
  assert.ok(!guard.isReadonly('ask_claude'));
});

test('工具报错也照样还原', async () => {
  const { proj, guard, root } = setup();
  const ppt = join(proj, 'a.pptx');
  touch(ppt, 'user');
  await assert.rejects(guard(root, async () => { touch(ppt, 'half written'); throw new Error('boom'); }), /boom/);
  assert.equal(readFileSync(ppt, 'utf8'), 'user');
});

test('文件在 PowerPoint 里开着（有 ~$ 锁文件）→ 即使是 dsh 自己写的也不许换掉，每次都拦', async () => {
  const { proj, guard, root } = setup();
  const ppt = join(proj, '回购条款内部培训-底稿.pptx');
  await guard(root, async () => touch(ppt, 'dsh v1'));          // dsh 生成
  touch(join(proj, '~$回购条款内部培训-底稿.pptx'), 'lock');       // 用户在 PowerPoint 里打开
  const r1 = await guard(root, async () => touch(ppt, 'dsh v2'));
  assert.equal(readFileSync(ppt, 'utf8'), 'dsh v1');
  assert.match(r1.notice, /开着/);
  const r2 = await guard(root, async () => touch(ppt, 'dsh v3'));   // 还开着 → 还拦
  assert.equal(readFileSync(ppt, 'utf8'), 'dsh v1');
  assert.notEqual(r2.notice, '');
  rmSync(join(proj, '~$回购条款内部培训-底稿.pptx'));              // 用户关掉
  const r3 = await guard(root, async () => touch(ppt, 'dsh v4'));
  assert.equal(r3.notice, '');
  assert.equal(readFileSync(ppt, 'utf8'), 'dsh v4');
});

test('Word 长文件名的锁文件会去掉开头两个字，也认得', async () => {
  const { proj, guard, root } = setup();
  const doc = join(proj, '股权回购协议修订稿.docx');
  await guard(root, async () => touch(doc, 'v1'));
  touch(join(proj, '~$回购协议修订稿.docx'), 'lock');
  const r = await guard(root, async () => touch(doc, 'v2'));
  assert.equal(readFileSync(doc, 'utf8'), 'v1');
  assert.match(r.notice, /开着/);
});

test('外壳工具（ptc run_code、子代理）不占锁，名字认得', () => {
  const { guard } = setup();
  for (const n of ['run_code', 'agent', 'wait_agent']) assert.ok(guard.isContainer(n), n);
  for (const n of ['bash', 'write', 'agent_x', 'interrupt_agent']) assert.ok(!guard.isContainer(n), n);
});

test('调用里面套调用（同一文件夹）不会卡死：等锁超时后直接跑', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fg-'));
  const root = join(home, 'Desktop', '工作');
  mkdirSync(root, { recursive: true });
  const guard = createFileGuard({ home, lockWaitMs: 50 });
  const t0 = Date.now();
  const { result } = await guard(root, async () => (await guard(root, async () => 'inner')).result);
  assert.equal(result, 'inner');
  assert.ok(Date.now() - t0 < 5000);
});

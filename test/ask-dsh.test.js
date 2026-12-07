import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { askDsh, readKey, buildDshPrompt } from '../lib/ask-dsh.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fake-dsh.mjs');
async function fakeHome() {
  const home = await mkdtemp(join(tmpdir(), 'askdsh-'));
  await mkdir(join(home, 'proj')); await mkdir(join(home, '.dsh/agent-bridge'), { recursive: true });
  return home;
}
const task = '目标：把 notes.txt 总结成三条要点写进 out.md';

test('readKey：只认 sk- 开头的，没填返回 null', async () => {
  const home = await fakeHome();
  assert.equal(await readKey(home), null);
  await writeFile(join(home, '.dsh/agent-bridge/deepseek.env'), '# 注释\nDEEPSEEK_API_KEY=\n');
  assert.equal(await readKey(home), null);
  await writeFile(join(home, '.dsh/agent-bridge/deepseek.env'), 'DEEPSEEK_API_KEY="sk-abc123"\n');
  assert.deepEqual(await readKey(home), { DEEPSEEK_API_KEY: 'sk-abc123' });
});

test('askDsh：拿到汇报、改过的文件、被沙箱拦的操作，key 传给子进程', async () => {
  const home = await fakeHome();
  await writeFile(join(home, '.dsh/agent-bridge/deepseek.env'), 'DEEPSEEK_API_KEY=sk-test\n');
  const r = await askDsh({ cwd: join(home, 'proj'), task }, { home, dshPath: FAKE });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.report, 'HAS_TASK=true KEY=true');
  assert.equal(r.filesChanged.length, 1); assert.ok(r.filesChanged[0].endsWith('/proj/out.md'));
  assert.equal(r.sandboxDenials.length, 1);
  assert.match(await readFile(join(home, '.dsh/agent-bridge/runs.jsonl'), 'utf8'), /"dir":"claude->dsh"/);
  const job = JSON.parse(await readFile(join(home, '.dsh/agent-bridge/dsh-job.json'), 'utf8'));
  assert.equal(job.status, 'idle'); assert.ok(job.lastStarted);
});

test('askDsh：没 key、任务单太短、cwd 不对、dsh 报错时不泄露 key', async () => {
  const home = await fakeHome(), cwd = join(home, 'proj');
  assert.equal((await askDsh({ cwd, task }, { home, dshPath: FAKE })).code, 'no-key');
  assert.equal((await askDsh({ cwd, task: '总结' }, { home, dshPath: FAKE })).code, 'bad-task');
  assert.equal((await askDsh({ cwd: '~', task }, { home, dshPath: FAKE })).code, 'invalid-cwd');
  process.env.FAKE_DSH = 'nokey';
  try {
    const r = await askDsh({ cwd, task }, { home, dshPath: FAKE, env: { ...process.env } });
    assert.equal(r.ok, false); assert.equal(r.code, 'MISSING_CREDENTIAL'); assert.ok(!r.message.includes('sk-leak'));
  } finally { delete process.env.FAKE_DSH; }
  assert.match(buildDshPrompt(task), /不要写 \.claude\/handoff\/NEXT\.md/);
});

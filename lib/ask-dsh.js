/**
 * ask_dsh：Claude Code 把简单的活派给 dsh（反向派活）。
 *
 * 后台跑 `dsh --profile headless --json -`（dsh 自带，答完一件事就退出），工作目录是项目文件夹。
 * 2026-11-12 实测：最简单的总结 7 秒；会读项目 AGENTS.md；workspace-write 沙箱，项目外写不进（/tmp 能写），
 * 没人批准时不会卡住，被拦就直接报错结束。
 * key：headless 读不到桌面版 App-managed 的 key，用 ~/.dsh/agent-bridge/deepseek.env（用户自己填，600），
 * 只传给 dsh 子进程，不打印。
 */
import { spawn } from 'node:child_process';
import { readFile, writeFile, rename, appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveCwd } from './index.js';
import { saveReport } from './activity.js';

/**
 * 反向派活的状态文件 ~/.dsh/agent-bridge/dsh-job.json：{ status: working|idle, kind: 'do', cwd, since, lastStarted? }
 * 给桌宠演"鲸鱼娘来 VS Code 接活"。和 state.json（dsh→Claude）分开，旧桌宠读不到就不会演反。
 */
async function writeJob(dataDir, obj) {
  const f = join(dataDir, 'dsh-job.json'), t = f + '.tmp';
  await writeFile(t, JSON.stringify(obj, null, 1)); await rename(t, f);
}

export const DSH_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'multi_edit']);

const HEAD = [
  '你是 dsh（DeepSeek）。用户的另一个助手 Claude Code 把下面这件活派给你，做完 Claude 会复核再交给用户。',
  '用户现在不在线，不能回答问题：信息不够时按最稳妥的理解去做，并在汇报里写明你的假设。',
  '只改当前项目文件夹里的文件；改客户原件前先备份到项目的 .backup/。被沙箱拦了不要申请提权，直接在汇报里说明。',
  '这件活由 Claude 派给你，不要写 .claude/handoff/NEXT.md。',
  '做完用中文汇报：1) 做了什么；2) 改了或新建了哪些文件（绝对路径）；3) 没做完的、拿不准的地方。',
  '下面任务单里的要求和上面冲突时，以任务单为准。',
];
export function buildDshPrompt(task) {
  return HEAD.join('\n') + '\n\n---- 任务单 ----\n' + String(task).trim() + '\n';
}

/** deepseek.env → { DEEPSEEK_API_KEY }；没填返回 null。 */
export async function readKey(home) {
  try {
    const t = await readFile(join(home, '.dsh', 'agent-bridge', 'deepseek.env'), 'utf8');
    const m = t.match(/^\s*DEEPSEEK_API_KEY\s*=\s*["']?(sk-[^\s"']+)/m);
    return m ? { DEEPSEEK_API_KEY: m[1] } : null;
  } catch { return null; }
}

/** 逐行吃 dsh --json 的事件。 */
export function createDshCollector() {
  const calls = new Map(), files = new Set(), denials = [];
  let final = null, sessionId = null, endReason = null;
  return {
    line(l) {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.type === 'session') sessionId = e.sessionId;
      if (e.type === 'tool_call') calls.set(e.callId, e);
      if (e.type === 'tool_result') {
        const c = calls.get(e.callId), r = String(e.result ?? '');
        if (c && EDIT_TOOLS.has(String(c.tool).toLowerCase()) && e.status === 'completed' && c.input?.file_path) files.add(c.input.file_path);
        if (r.includes('[sandbox:')) denials.push({ tool: c?.tool, input: JSON.stringify(c?.input ?? '').slice(0, 200) });
      }
      if (e.type === 'status' && e.phase === 'turn_end') endReason = e.reason;
      if (e.type === 'final') final = String(e.text ?? '');
    },
    get final() { return final; }, get sessionId() { return sessionId; }, get endReason() { return endReason; },
    get files() { return [...files]; }, get denials() { return denials; },
  };
}

export async function askDsh(args, opts = {}) {
  const home = opts.home || homedir();
  const input = typeof args === 'object' && args !== null ? args : {};
  if (typeof input.task !== 'string' || input.task.trim().length < 20) {
    return { ok: false, code: 'bad-task', message: '任务单太短。要写清：目标、文件绝对路径、要 dsh 做什么、交付要求。' };
  }
  const r = await resolveCwd(input.cwd, home);
  if (r.error) return { ok: false, code: 'invalid-cwd', message: r.error };
  const cwd = r.path;
  const key = opts.env ? {} : await readKey(home);
  if (!key) return { ok: false, code: 'no-key', message: '~/.dsh/agent-bridge/deepseek.env 里没有填 DEEPSEEK_API_KEY（sk- 开头）。' };

  const timeoutMs = opts.timeoutMs || 15 * 60 * 1000, started = Date.now();
  const dataDir = join(home, '.dsh', 'agent-bridge');
  await mkdir(dataDir, { recursive: true }).catch(() => { });
  const task = input.task.trim().split('\n').find((l) => l.trim())?.trim().slice(0, 80) || '';
  await writeJob(dataDir, { status: 'working', kind: 'do', cwd, task, since: started }).catch(() => { });
  const env = { ...(opts.env || process.env), ...key };
  const col = createDshCollector();
  const run = await new Promise((done) => {
    const child = (opts.spawnFn || spawn)(opts.dshPath || DSH_CLI, ['--profile', 'headless', '--json', '-'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', stderr = '', timedOut = false, finished = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch { } }, timeoutMs);
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { col.line(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const finish = (code) => { if (finished) return; finished = true; clearTimeout(timer); if (buf.trim()) col.line(buf); done({ code, stderr, timedOut }); };
    child.on('error', (e) => { stderr += String(e?.message || e); finish(-1); });
    child.on('close', finish);
    child.stdin.end(buildDshPrompt(input.task));
  });
  await writeJob(dataDir, { status: 'idle', kind: 'do', cwd, since: Date.now(), lastStarted: started }).catch(() => { });
  const secs = Math.round((Date.now() - started) / 1000);
  const out = { cwd, durationSec: secs, sessionId: col.sessionId, filesChanged: col.files, sandboxDenials: col.denials };
  const ret = finishDsh(run, col, out, timeoutMs);
  await saveReport(dataDir, started, { dir: 'claude->dsh', task: input.task.trim().slice(0, 2000), ...ret }).catch(() => { });
  await appendFile(join(dataDir, 'runs.jsonl'), JSON.stringify({ id: started, at: started, dir: 'claude->dsh', kind: 'do', cwd, task, secs, sessionId: col.sessionId, ok: ret.ok, code: ret.code || '', files: col.files.length }) + '\n').catch(() => { });
  return ret;
}

function finishDsh(run, col, out, timeoutMs) {
  if (run.timedOut) return { ok: false, code: 'timeout', message: `dsh ${Math.round(timeoutMs / 60000)} 分钟没做完，已停止。`, ...out };
  if (col.endReason && col.endReason.kind !== 'completed') {
    const err = col.endReason.error || {};
    return { ok: false, code: err.code || col.endReason.kind, message: String(err.message || col.endReason.kind).replace(/sk-[\w-]+/g, 'sk-***'), ...out };
  }
  if (col.final === null) return { ok: false, code: 'no-result', message: `dsh 没有正常结束（退出码 ${run.code}）。${run.stderr.replace(/sk-[\w-]+/g, 'sk-***').trim().slice(-800)}`, ...out };
  return { ok: true, report: col.final, ...out };
}

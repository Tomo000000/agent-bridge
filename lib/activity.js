/**
 * 右侧边栏"助手动态"的数据（2026-11-17 用户要求：自动打开、存汇报全文）。
 * - 每次派活（dsh→Claude 和 Claude→dsh）的汇报全文存在 ~/.dsh/agent-bridge/reports/<开始毫秒>.json，只在本机，最多留 200 份。
 * - GET /agent-bridge/activity：正在做的 + 用户自己开的任务（own，lib/presence.js）+ 今天的记录 + Claude 额度 + Antigravity 额度（agUsage）。
 * - GET /agent-bridge/report?id=<开始毫秒>：一份汇报全文。
 */
import { readFile, writeFile, mkdir, readdir, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { ownSessions } from './presence.js';

export const KEEP_REPORTS = 200;
const STUCK_MS = 35 * 60 * 1000;

export async function saveReport(dataDir, id, obj, keep = KEEP_REPORTS) {
  const dir = join(dataDir, 'reports');
  await mkdir(dir, { recursive: true });
  const f = join(dir, `${id}.json`), t = f + '.tmp';
  await writeFile(t, JSON.stringify(obj)); await rename(t, f);
  const names = (await readdir(dir)).filter((n) => /^\d+\.json$/.test(n)).sort((a, b) => parseInt(a) - parseInt(b));
  for (const n of names.slice(0, Math.max(0, names.length - keep))) await rm(join(dir, n), { force: true }).catch(() => { });
}

const readJson = async (f) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return null; } };

/** state.json / dsh-job.json → 正在做的（卡死的、idle 的返回 null）。 */
export function activeJob(st, who, now = Date.now()) {
  if (!st || st.status !== 'working' || !(now - (+st.since || 0) < STUCK_MS)) return null;
  return { who, kind: st.kind === 'review' ? 'review' : 'do', cwd: st.cwd || '', task: st.task || '', step: st.step || '', steps: st.steps || 0, since: +st.since || now };
}

/** runs.jsonl → 今天（本地时间）的记录，新的在前，最多 50 条。旧记录没有 dir 的是 dsh→Claude。 */
export function todayRuns(text, now = Date.now()) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  const out = [];
  for (const l of String(text || '').split('\n')) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (!r || !(+r.at >= d.getTime())) continue;
    out.push({ id: r.id ?? r.at, at: +r.at, dir: r.dir || 'dsh->claude', kind: r.kind || 'do', cwd: r.cwd || '', task: r.task || '', secs: r.secs || 0, ok: !!r.ok, code: r.code || '', files: r.files || 0, hasReport: r.id !== undefined });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 50);
}

export async function activity(dataDir, usageReader, now = Date.now(), agUsageReader = null, ownReader = () => ownSessions(dataDir)) {
  const [claude, dsh, ag, runs, own] = await Promise.all([
    readJson(join(dataDir, 'state.json')), readJson(join(dataDir, 'dsh-job.json')), readJson(join(dataDir, 'ag-job.json')),
    readFile(join(dataDir, 'runs.jsonl'), 'utf8').catch(() => ''),
    Promise.resolve().then(ownReader).catch(() => []),   // 用户自己在 VS Code / Antigravity 里开的（2026-11-18）
  ]);
  let usage = null; try { usage = usageReader ? await usageReader() : null; } catch { }
  let agUsage = null; try { agUsage = agUsageReader ? await agUsageReader() : null; } catch { }
  return { ok: true, now, agUsage, own: Array.isArray(own) ? own : [], active: [activeJob(claude, 'claude', now), activeJob(dsh, 'dsh', now), activeJob(ag, 'antigravity', now)].filter(Boolean), runs: todayRuns(runs, now), usage };
}

export async function report(dataDir, id) {
  if (!/^\d{1,16}$/.test(String(id))) return null;
  return readJson(join(dataDir, 'reports', `${id}.json`));
}

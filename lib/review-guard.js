/**
 * 复核提醒（2026-11-13，用户要求）：用户说"准备发了，再复核一遍"时，dsh 好几次自己核完就说"可以发"，
 * 没派 Claude；或者以为早前那版审过就算数。规矩写了也会漏（长会话 + flash 模型），所以插件兜底：
 *
 * 每次组装提示词时，看当前会话的项目文件夹里有没有"交付文件"（docx/xlsx/pptx/pdf…，近 7 天改过）
 * 在最后一次 Claude 复核之后又改过（或从没复核过）。有就在运行时上下文里列出来，并写明：
 * 用户要发、要复核、问 Claude 审过没时，必须先对这些文件派 ask_claude kind:"review"。
 *
 * 复核记录直接用 ~/.dsh/agent-bridge/runs.jsonl（ask_claude 每次都写）：kind=review 且 ok 的那条，
 * 复核覆盖它 cwd 下的所有文件，截止时间 = 开始时间 + 用时（复核中 Claude 自己改的文件不算"复核后改过"）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

export const DELIVERABLE = /\.(docx?|xlsx?|pptx?|pdf)$/i;
const MAX_DEPTH = 3, RECENT_MS = 7 * 24 * 3600 * 1000, MAX_FILES = 400, MAX_LIST = 8, SLACK_MS = 5000;

/** runs.jsonl 文本 → 成功的复核 [{ cwd, until }] */
export function parseReviews(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r && r.kind === 'review' && r.ok && typeof r.cwd === 'string' && Number.isFinite(r.at))
      out.push({ cwd: r.cwd, until: r.at + (Number.isFinite(r.secs) ? r.secs * 1000 : 0) });
  }
  return out;
}

const under = (file, dir) => file === dir || file.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** 这个文件最后一次被 Claude 复核覆盖到的时间（没有返回 0） */
export function reviewedAt(file, reviews) {
  let t = 0;
  for (const r of reviews) if (under(file, r.cwd) && r.until > t) t = r.until;
  return t;
}

/** 项目文件夹里近期改过的交付文件（跳过隐藏目录、.backup、node_modules、Word 临时文件 ~$） */
export function scanDeliverables(cwd, now = Date.now(), fs = { readdirSync, statSync }) {
  const out = [];
  const walk = (dir, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= MAX_FILES) return;
      const n = e.name;
      if (n.startsWith('.') || n.startsWith('~$') || n === 'node_modules') continue;
      const p = join(dir, n);
      if (e.isDirectory()) { if (depth < MAX_DEPTH) walk(p, depth + 1); continue; }
      if (!DELIVERABLE.test(n)) continue;
      let st; try { st = fs.statSync(p); } catch { continue; }
      if (now - st.mtimeMs <= RECENT_MS) out.push({ path: p, mtime: st.mtimeMs });
    }
  };
  walk(cwd, 0);
  return out;
}

/** 复核后又改过（或从没复核过）的交付文件，新改的在前 */
export function staleDeliverables(files, reviews) {
  return files.map((f) => ({ ...f, reviewed: reviewedAt(f.path, reviews) }))
    .filter((f) => f.mtime > f.reviewed + SLACK_MS)
    .sort((a, b) => b.mtime - a.mtime);
}

const hm = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

export function reminderText(stale, cwd) {
  if (!stale.length) return '';
  const rel = (p) => (under(p, cwd) ? p.slice(cwd.length).replace(/^\//, '') : p);
  const lines = stale.slice(0, MAX_LIST).map((f) => `- ${rel(f.path)}（${hm(f.mtime)} 改过；${f.reviewed ? `Claude 上次复核 ${hm(f.reviewed)}` : '从没经 Claude 复核'}）`);
  if (stale.length > MAX_LIST) lines.push(`- ……另有 ${stale.length - MAX_LIST} 个`);
  return [
    '## Claude 复核状态（agent-bridge 插件自动生成）',
    `项目文件夹 ${cwd} 里，下面这些交付文件在最后一次 Claude 复核之后又改过，或者从没经 Claude 复核：`,
    ...lines,
    '规矩：主人说"准备发了 / 要发了 / 再复核一遍 / 核对一下 / 没问题我就发"，或问"Claude 审过没"时，只要涉及上面的文件，',
    '必须先用 ask_claude（kind:"review"）把当前最新版派给 Claude 复核，再回答能不能发。你可以先自己看，但不能用自己的复核代替；',
    '早前某一版审过不算，改过就要重审。回复第一句写明是"Claude 已复核"还是"我自己核的，未经 Claude 复核"。主人说"不用复核"时照主人说的办。',
  ].join('\n');
}

/**
 * 最新版提醒（2026-11-26，用户要求）：主人每轮都会自己改稿，修订必须在主人最新保存的版本上做。
 * dsh 漏过两次：11-20 从旧基准件重跑脚本、冲掉主人改动；11-25 正文稿更新了，redline 还停在旧版。
 * 所以每次组装都列出最近改过的 Word 文件，并找出"redline 比同名正文稿旧"的。
 */
const WORD = /\.docx?$/i;
const REDLINE = /\s*[(（]?\s*(redline|red-line|修订稿|修订版|修订对照|对照稿|tracked changes|track changes)\s*[)）]?\s*/i;
const OFFICE = /\.(docx?|pptx?|xlsx?)$/i;
const PAIR_SLACK_MS = 60 * 1000, MAX_NEWEST = 3;
const baseOf = (p) => { const i = p.lastIndexOf(sep); return { dir: p.slice(0, i), name: p.slice(i + 1).replace(WORD, '') }; };

/** redline 比同文件夹同名正文稿旧的 [{ redline, clean }] */
export function staleRedlines(files) {
  const word = files.filter((f) => WORD.test(f.path));
  const out = [];
  for (const r of word) {
    const b = baseOf(r.path);
    if (!REDLINE.test(b.name)) continue;
    const want = b.name.replace(REDLINE, ' ').replace(/\s+/g, ' ').trim();
    const clean = word.find((f) => { const c = baseOf(f.path); return c.dir === b.dir && !REDLINE.test(c.name) && c.name.replace(/\s+/g, ' ').trim() === want; });
    if (clean && clean.mtime > r.mtime + PAIR_SLACK_MS) out.push({ redline: r, clean });
  }
  return out;
}

export function versionText(files, cwd) {
  const word = files.filter((f) => OFFICE.test(f.path)).sort((a, b) => b.mtime - a.mtime);
  if (!word.length) return '';
  const rel = (p) => (under(p, cwd) ? p.slice(cwd.length).replace(/^\//, '') : p);
  const lines = word.slice(0, MAX_NEWEST).map((f) => `- ${rel(f.path)}（${hm(f.mtime)} 保存）`);
  const stale = staleRedlines(files).map(({ redline, clean }) =>
    `- ⚠ ${rel(redline.path)}（${hm(redline.mtime)}）比正文稿 ${rel(clean.path)}（${hm(clean.mtime)}）旧：正文改过、redline 没跟上，出稿前要按最新正文补齐。`);
  return [
    '## 最新版本（agent-bridge 插件自动生成）',
    `项目文件夹 ${cwd} 里最近保存的 Word/PPT/Excel 文件（新的在前）：`,
    ...lines,
    ...(stale.length ? ['', ...stale] : []),
    '规矩（主人定，每次都适用，不只是"第二轮"）：主人每轮都会自己再改，所以任何修订、改稿、出 redline，底稿都必须是主人最新保存的那一版——',
    '通常就是上面最新的那个，拿不准就先问。动手前：①复制到 .backup/用户版-HHMM.<原扩展名>；②和你上一次交付的版本比对，第一句告诉主人"你改了……，我在你 HH:MM 保存的版本上接着改"；',
    '③在它上面增量改、另存新版本。禁止从旧版、基准件或自己的中间件重跑脚本覆盖。正文稿和 redline 两份都要更新到同一版。',
  ].join('\n');
}

/**
 * 给 systemPrompt.context 用的同步文本函数（带缓存）。getCwd(context) 解析当前会话的项目文件夹。
 */
export function createReviewGuard({ home = homedir(), dataDir = join(home, '.dsh', 'agent-bridge'), ttlMs = 15000, now = () => Date.now(), fs } = {}) {
  const cache = new Map();
  return function text(cwd) {
    if (!cwd || cwd === home || cwd === sep || !under(cwd, home)) return '';
    const t = now(), hit = cache.get(cwd);
    if (hit && t - hit.at < ttlMs) return hit.text;
    let runs = ''; try { runs = (fs?.readFileSync || readFileSync)(join(dataDir, 'runs.jsonl'), 'utf8'); } catch { }
    const files = scanDeliverables(cwd, t, fs);
    const out = [versionText(files, cwd), reminderText(staleDeliverables(files, parseReviews(runs)), cwd)].filter(Boolean).join('\n\n');
    cache.set(cwd, { at: t, text: out });
    if (cache.size > 50) cache.delete(cache.keys().next().value);
    return out;
  };
}

/** 从组装上下文里找会话 id（同 dsh-wechat 的做法：agent.session.header.id → session.id → id） */
export function sessionIdOf(c) {
  if (!c || typeof c !== 'object') return undefined;
  for (const v of [c, c.agent, c.scope, c.session]) {
    if (!v || typeof v !== 'object') continue;
    for (const id of [v.session?.header?.id, v.session?.id, v.header?.id, v.id]) if (typeof id === 'string' && id) return id;
  }
  return undefined;
}

/** 组装上下文里直接带的项目文件夹（有就用，免得依赖事件） */
export function cwdOf(c) {
  if (!c || typeof c !== 'object') return undefined;
  for (const v of [c, c.agent, c.scope, c.session]) {
    if (!v || typeof v !== 'object') continue;
    for (const p of [v.session?.header?.cwd, v.header?.cwd, v.cwd]) if (typeof p === 'string' && p) return p;
  }
  return undefined;
}

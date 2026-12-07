/**
 * "助手动态"里用户自己开的任务（2026-11-18 用户要求：dsh 当主窗口，要在 dsh 里看到另外两位在干嘛）。
 * 不经桌宠，直接读两边的记录，VS Code / 桌宠没开也能看：
 * - Claude Code：~/.claude/projects/<项目>/<会话>.jsonl，15 分钟内动过的。entrypoint 为 sdk-cli 的是 ask_claude 派的（已在"正在做"里），跳过。
 *   状态判法同 Claude娘 extension.js 的 entryState：最后一条 assistant 停在 tool_use 超过 25 秒 = 等你批准；end_turn 2 分钟内 = 刚做完。
 *   标题：记录里的 ai-title / custom-title。
 * - Antigravity：~/.gemini/antigravity/conversation_summaries.db（CASCADE_RUN_STATUS_RUNNING = 在跑）+ conversations/<id>.db 最后一步 status==9 = 等批准
 *   （同星喵 main.js，2026-11-18 实跑核对过）。ask_antigravity 派的对话（runs.jsonl 的 sessionId、ag-job.json 的 conversationId）跳过。
 *   库是 WAL：Antigravity 没开着库时 sqlite3 -readonly 报错 14，退回 immutable 读主文件。
 */
import { readdir, stat, open, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, basename, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';

const MIN = 60 * 1000;
const WAIT_MS = 25 * 1000, DONE_MS = 2 * MIN, RECENT_MS = 15 * MIN;

async function readSlice(file, fromEnd, len) {
  let fh;
  try {
    fh = await open(file, 'r');
    const size = (await fh.stat()).size, n = Math.min(size, len), buf = Buffer.alloc(n);
    await fh.read(buf, 0, n, fromEnd ? size - n : 0);
    return buf.toString('utf8');
  } catch { return ''; } finally { if (fh) await fh.close().catch(() => { }); }
}
const lines = (text) => text.split('\n').map((s) => s.trim()).filter((s) => s.startsWith('{')).map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
const isPrompt = (e) => e.type === 'user' && !e.isSidechain && !e.isMeta && (typeof e.message?.content === 'string'
  ? !/^\s*<(local-command|command-name|command-message)/.test(e.message.content)
  : Array.isArray(e.message?.content) && e.message.content.some((b) => b && b.type === 'text'));
const titleOf = (es) => { for (let i = es.length - 1; i >= 0; i--) { const e = es[i]; if (e.type === 'custom-title' && e.customTitle) return String(e.customTitle); if (e.type === 'ai-title' && e.aiTitle) return String(e.aiTitle); } return ''; };

/** 一份会话记录的尾巴 → { entry, entrypoint, title, turnAt, cwd }（entry = 最后一条主会话 user/assistant）。 */
export function parseTail(text) {
  const es = lines(text);
  let entry = null, entrypoint = '', turnAt = 0, cwd = '';
  for (let i = es.length - 1; i >= 0; i--) {
    const e = es[i];
    if (!entrypoint && e.entrypoint) entrypoint = String(e.entrypoint);
    if (!cwd && e.cwd && !e.isSidechain) cwd = String(e.cwd);
    if (!entry && (e.type === 'assistant' || e.type === 'user') && !e.isSidechain) entry = e;
    if (!turnAt && isPrompt(e)) turnAt = Date.parse(e.timestamp) || 0;
    if (entry && entrypoint && turnAt && cwd) break;
  }
  return { entry, entrypoint, title: titleOf(es), turnAt, cwd };
}

/** 同 Claude娘 entryState，只回 working / waiting / done / idle。 */
export function claudeState(entry, mtime, now = Date.now()) {
  const age = now - mtime;
  if (!entry || age > RECENT_MS) return 'idle';
  const msg = entry.message || {};
  if (entry.type === 'assistant') {
    if (msg.stop_reason === 'end_turn') return age < DONE_MS ? 'done' : 'idle';
    if (msg.stop_reason === 'tool_use' && age > WAIT_MS) return 'waiting';
    return 'working';
  }
  if (typeof msg.content === 'string' && /^\s*<(local-command|command-name)/.test(msg.content)) return 'idle';
  return 'working';
}

const cache = new Map();   // file → { mtime, parsed }
let listed = { at: 0, files: [] };
export async function claudeSessions(home = homedir(), now = Date.now()) {
  const dir = join(home, '.claude', 'projects');
  if (now - listed.at > 15000) {
    const files = [];
    try {
      for (const d of await readdir(dir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        try { for (const f of await readdir(join(dir, d.name))) if (f.endsWith('.jsonl')) files.push(join(dir, d.name, f)); } catch { }
      }
    } catch { }
    listed = { at: now, files };
  }
  const out = [];
  for (const file of listed.files) {
    let mtime; try { mtime = (await stat(file)).mtimeMs; } catch { continue; }
    if (now - mtime > RECENT_MS) continue;
    let c = cache.get(file);
    if (!c || c.mtime !== mtime) {
      const parsed = parseTail(await readSlice(file, true, 256 * 1024));
      if (!parsed.title) parsed.title = titleOf(lines(await readSlice(file, false, 64 * 1024)));
      if (!parsed.title && c) parsed.title = c.parsed.title;
      // 本轮工具输出多时提问会被挤出 256KB 尾巴：沿用上次记下的；第一次见就往前多读一次（新提问一定在尾巴里）
      if (!parsed.turnAt) parsed.turnAt = c ? c.parsed.turnAt : parseTail(await readSlice(file, true, 4 * 1024 * 1024)).turnAt;
      c = { mtime, parsed }; cache.set(file, c);
    }
    const p = c.parsed;
    if (p.entrypoint === 'sdk-cli') continue;   // ask_claude 派的
    const state = claudeState(p.entry, mtime, now);
    if (state === 'idle') continue;
    const cwd = p.cwd;
    out.push({ who: 'claude', id: basename(file, '.jsonl'), state, title: p.title, cwd, since: p.turnAt || mtime, at: mtime });
  }
  if (cache.size > 300) cache.clear();
  return out;
}

const sqlite = (db, q) => new Promise((res) => execFile('/usr/bin/sqlite3', ['-readonly', '-json', db, q], { timeout: 3000, maxBuffer: 1 << 20 },
  (e, out) => { try { res(e ? null : JSON.parse(out || '[]')); } catch { res(null); } }));
export const sql = async (db, q) => (await sqlite(db, q)) ?? (existsSync(db) && !existsSync(db + '-wal') ? sqlite('file:' + encodeURI(db) + '?immutable=1', q) : null);

const agSeen = new Map();   // 对话 id → 第一次看到在跑的时间（库里没有本轮开始时间）
/** 用户在 Antigravity 里自己开的对话。skip = ask_antigravity 派的对话 id。 */
export async function agSessions(agDir = join(homedir(), '.gemini', 'antigravity'), skip = new Set(), now = Date.now(), q = sql) {
  const rows = await q(join(agDir, 'conversation_summaries.db'),
    "select conversation_id id, title, status, parent_conversation_id parent, strftime('%s', substr(last_modified_time,1,19)) t from conversation_summaries order by last_modified_time desc limit 20");
  if (!rows) return [];
  const out = [];
  for (const r of rows) {
    if (r.parent || skip.has(r.id) || /^dsh：/.test(String(r.title || ''))) continue;   // ask_antigravity 开的对话标题是「dsh：…」
    const at = (+r.t || 0) * 1000, running = r.status === 'CASCADE_RUN_STATUS_RUNNING' && now - at < 30 * MIN;
    if (running && !agSeen.has(r.id)) agSeen.set(r.id, now);
    let state = running ? 'working' : now - at < DONE_MS && agSeen.has(r.id) ? 'done' : 'idle';
    if (!running && state === 'idle') agSeen.delete(r.id);
    if (state === 'idle') continue;
    if (running) {
      const st = await q(join(agDir, 'conversations', String(r.id).replace(/[^\w-]/g, '') + '.db'), 'select status from steps order by idx desc limit 1');
      if (st && st[0] && st[0].status === 9) state = 'waiting';
    }
    const subs = rows.filter((x) => x.parent === r.id && x.status === 'CASCADE_RUN_STATUS_RUNNING').length;
    out.push({ who: 'antigravity', id: r.id, state, title: String(r.title || ''), cwd: '', since: agSeen.get(r.id) || at, at, subs });
  }
  if (agSeen.size > 100) agSeen.clear();
  return out;
}

/** ask_antigravity 派过的对话 id：runs.jsonl 的 sessionId + 正在跑的 ag-job.json 的 conversationId。 */
export async function dispatchedAg(dataDir) {
  const ids = new Set();
  try { for (const l of (await readFile(join(dataDir, 'runs.jsonl'), 'utf8')).split('\n').slice(-300)) { try { const r = JSON.parse(l); if (/->antigravity$/.test(r.dir || '') && r.sessionId) ids.add(r.sessionId); } catch { } } } catch { }
  try { const j = JSON.parse(await readFile(join(dataDir, 'ag-job.json'), 'utf8')); if (j.conversationId) ids.add(j.conversationId); } catch { }
  return ids;
}

const ORDER = { waiting: 0, working: 1, done: 2 };
/** 两边合起来：等批准的在前，其次在干活的，最后刚做完的；同档新的在前。 */
export async function ownSessions(dataDir, opts = {}) {
  const now = opts.now ?? Date.now();
  const [c, a] = await Promise.all([
    claudeSessions(opts.home, now).catch(() => []),
    dispatchedAg(dataDir).then((skip) => agSessions(opts.agDir, skip, now, opts.sql)).catch(() => []),
  ]);
  return c.concat(a).sort((x, y) => ORDER[x.state] - ORDER[y.state] || y.at - x.at).slice(0, 8);
}

export const APPS = { claude: 'com.microsoft.VSCode', antigravity: 'com.google.antigravity' };
/** cwd 落在哪个已开的 VS Code 窗口文件夹里：读 Claude娘每 10 秒登记的 $TMPDIR/claude-chan/win-*（{folders, t}，1 分钟没刷新算关了）。 */
export async function vscodeFolderFor(cwd, dir = join(tmpdir(), 'claude-chan'), now = Date.now()) {
  if (!cwd) return '';
  let best = '';
  try {
    for (const f of await readdir(dir)) {
      if (!f.startsWith('win-')) continue;
      try {
        const w = JSON.parse(await readFile(join(dir, f), 'utf8'));
        if (!(now - w.t < 60000)) continue;
        for (const x of w.folders || []) if ((cwd === x || cwd.startsWith(x.endsWith(sep) ? x : x + sep)) && x.length > best.length) best = x;
      } catch { }
    }
  } catch { }
  return best;
}
/** 点一下跳过去：会话所在的文件夹开在某个 VS Code 窗口里就用 code <文件夹> 叫出那个窗口（不会新开），否则只把 App 叫到前面。 */
export function openApp(who, cwd = '') {
  return new Promise(async (done) => {
    if (who === 'claude') {
      const folder = await vscodeFolderFor(cwd);
      const code = ['/usr/local/bin/code', '/opt/homebrew/bin/code', '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'].find((p) => existsSync(p));
      if (folder && code) {
        const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
        return execFile(code, [folder], { timeout: 8000, env }, (e) => done(!e));
      }
    }
    const b = APPS[who]; if (!b) return done(false);
    execFile('open', ['-b', b], { timeout: 8000 }, (e) => done(!e));
  });
}

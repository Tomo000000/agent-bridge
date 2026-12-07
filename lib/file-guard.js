/**
 * 文件保护（2026-11-27，用户要求："dsh 一个任务做久了之后还是会出现无视规则覆盖我的修改"）。
 *
 * 起因：内部培训-回购 的 PPT 由 generate_ppt_glo.py 每次从头重建；用户在 PowerPoint 里改完保存，
 * dsh 下一次重建就把用户改的全盖掉（16:46 一次，dsh 自己加的"重建前备份"也只是事后能找回）。
 * 规矩写在 AGENTS.md 里也会忘（长会话、会话交接后），所以在工具调用这一层硬拦：
 *
 * - 每次可能写文件的工具调用（bash、write、edit、ask_claude…）前后各扫一遍会话文件夹里的 Office 文件。
 * - 记住每个文件最后一次是谁写的（~/.dsh/agent-bridge/file-guard.json，跨会话）：工具调用期间变了 = 助手写的；
 *   两次调用之间变了、或第一次见到 = 用户（或客户）的版本。
 * - 调用前，把近 7 天动过的"用户版"用 APFS 克隆先拍一份（几乎不占空间）。
 * - 调用后，若某个用户版被改了或删了：把助手写出的内容挪到旁边的「<名字>-dsh新版-HHMMSS.<后缀>」，
 *   用户版还原回原文件名，另存一份到同目录 .backup/，并在工具结果末尾告诉 dsh 先并入用户的改动。
 * - 同一个用户版只拦一次（记 ack）：dsh 并完改动再写就放行，免得卡死。
 */
import * as nodeFs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, sep } from 'node:path';

export const OFFICE = /\.(docx?|xlsx?|pptx?)$/i;
const MAX_DEPTH = 6, MAX_FILES = 3000, RECENT_MS = 7 * 24 * 3600 * 1000, MAX_SNAP_BYTES = 200 * 1024 * 1024;
const SKIP_DIR = new Set(['node_modules', '__pycache__']);
/** 只读的工具不用扫（名字前缀匹配） */
const READONLY = /^(read|read_image|grep|glob|ls|list|find|search|web|fetch|todo|ask_user|present|skill|session|claude_usage|academic|memory|recall)/i;
/** 套着别的工具调用的"外壳"工具：ptc 的 run_code、子代理 agent / wait_agent。它们里面的每次调用会再走一遍 tools/execute，
 *  外壳要是也占着文件夹锁，里面的调用就永远等不到锁（2026-12-01 ptc 模式 ls 卡死）。外壳本身不管，里面真正读写的调用照样逐个保护。 */
const CONTAINER = /^(run_code|agent|wait_agent)$/i;
/** 等锁最多这么久，超时就不排队直接跑（宁可这次对"期间变化"的判断不准，也不能卡死） */
const LOCK_WAIT_MS = 60 * 1000;

const under = (file, dir) => file === dir || file.startsWith(dir.endsWith(sep) ? dir : dir + sep);
const pad = (n) => String(n).padStart(2, '0');
const hms = (d) => `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const ymd = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;

/**
 * 会话文件夹下的 Office 文件 → Map(path → {m, s, open})；跳过隐藏目录（含 .backup）。
 * open：同目录有 Office 的锁文件 ~$<名字>（长名字 Word 会去掉前一两个字），说明正在 Word/PPT/Excel 里开着。
 */
export function scanOffice(root, fs = nodeFs) {
  const out = new Map();
  const walk = (dir, depth) => {
    if (out.size >= MAX_FILES) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const locks = new Set(ents.filter((e) => e.name.startsWith('~$')).map((e) => e.name.slice(2)));
    const isOpen = (n) => locks.size > 0 && (locks.has(n) || locks.has(n.slice(1)) || locks.has(n.slice(2)));
    for (const e of ents) {
      if (out.size >= MAX_FILES) return;
      const n = e.name;
      if (n.startsWith('.') || n.startsWith('~$')) continue;
      const p = join(dir, n);
      if (e.isDirectory()) { if (depth < MAX_DEPTH && !SKIP_DIR.has(n)) walk(p, depth + 1); continue; }
      if (!e.isFile() || !OFFICE.test(n)) continue;
      try { const st = fs.statSync(p); out.set(p, { m: Math.round(st.mtimeMs), s: st.size, open: isOpen(n) }); } catch { }
    }
  };
  walk(root, 1);
  return out;
}

const same = (a, b) => !!a && !!b && a.m === b.m && a.s === b.s;

/** 旁边的新文件名：报价单.pptx → 报价单-dsh新版-164630.pptx（重名再加序号） */
export function sidePath(file, when, fs = nodeFs) {
  const ext = extname(file), stem = basename(file, ext), dir = dirname(file);
  for (let i = 0; i < 100; i++) {
    const p = join(dir, `${stem}-dsh新版-${hms(when)}${i ? '-' + i : ''}${ext}`);
    if (!fs.existsSync(p)) return p;
  }
  return join(dir, `${stem}-dsh新版-${when.getTime()}${ext}`);
}

function clone(fs, src, dst) {
  try { fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE); }   // APFS 上是克隆，不占空间
  catch { fs.copyFileSync(src, dst); }
}

/**
 * 建一个保护器。guard(root, run) 包住一次工具调用：run() 是真正执行，返回值原样带回，
 * 另给出 notice（有拦截时给 dsh 看的说明，没有就是 ''）。
 */
export function createFileGuard({
  home = homedir(), dataDir = join(home, '.dsh', 'agent-bridge'), now = () => Date.now(), fs = nodeFs, lockWaitMs = LOCK_WAIT_MS,
} = {}) {
  const stateFile = join(dataDir, 'file-guard.json'), snapRoot = join(dataDir, 'guard-snap');
  // 进程中途挂掉（12-02 两次 OOM）时快照目录来不及删；启动时清掉 1 小时前的残留
  try {
    for (const d of fs.readdirSync(snapRoot)) {
      const t = Number(d);
      if (Number.isFinite(t) && now() - t > 3600 * 1000) fs.rmSync(join(snapRoot, d), { recursive: true, force: true });
    }
  } catch { }
  let state = null;
  const load = () => {
    if (state) return state;
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch { state = {}; }
    return state;
  };
  const save = () => {
    try {
      const keys = Object.keys(state);
      if (keys.length > 20000) for (const k of keys.slice(0, keys.length - 20000)) delete state[k];
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state)); fs.renameSync(stateFile + '.tmp', stateFile);
    } catch { }
  };
  // 同一个文件夹的写操作排队，免得并行的两次调用互相把对方的写入当成"期间变化"
  const locks = new Map();
  const withLock = (key, fn) => {
    const prev = locks.get(key) || Promise.resolve();
    let timer;
    const waited = Promise.race([prev, new Promise((r) => { timer = setTimeout(r, lockWaitMs); })]).finally(() => clearTimeout(timer));
    const p = waited.then(fn, fn);
    const tail = p.catch(() => { });
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
    return p;
  };

  async function guard(root, run) {
    if (!root || root === home || root === sep || !under(root, home)) return { result: await run(), notice: '' };
    return withLock(root, async () => {
      const st = load(), t = now();
      const pre = scanOffice(root, fs);
      // 1. 两次调用之间变了 / 第一次见到 → 记成用户版
      for (const [p, cur] of pre) { const r = st[p]; if (!r || r.m !== cur.m || r.s !== cur.s) st[p] = { m: cur.m, s: cur.s, a: 0 }; }
      // 2. 要保护的：用户版、没拦过这一版、近 7 天动过 → 先克隆一份
      const snapDir = join(snapRoot, String(t));
      const snaps = new Map();
      for (const [p, cur] of pre) {
        const r = st[p];
        // 正在 Office 里开着的：不管是谁写的都不许换掉（11-27 dsh 在 PowerPoint 开着时重建，放映一点就崩）
        const guarded = cur.open || (!r.a && r.ack !== cur.m && t - cur.m <= RECENT_MS);
        if (!guarded || cur.s > MAX_SNAP_BYTES) continue;
        try { fs.mkdirSync(snapDir, { recursive: true }); const d = join(snapDir, String(snaps.size) + extname(p)); clone(fs, p, d); snaps.set(p, d); } catch { }
      }
      let result, error;
      try { result = await run(); } catch (e) { error = e; }
      // 3. 调用期间变了的：用户版被盖 → 挪开、还原；其余记成助手写的
      const post = scanOffice(root, fs), hits = [], when = new Date(now());
      for (const [p, before] of pre) {
        const after = post.get(p);
        if (same(before, after)) continue;
        const snap = snaps.get(p);
        if (!snap) { if (after) st[p] = { m: after.m, s: after.s, a: 1 }; else delete st[p]; continue; }
        try {
          let moved = '';
          if (after) { moved = sidePath(p, when, fs); fs.renameSync(p, moved); st[moved] = { m: after.m, s: after.s, a: 1 }; }
          fs.copyFileSync(snap, p);
          try { fs.utimesSync(p, new Date(before.m), new Date(before.m)); } catch { }
          const bdir = join(dirname(p), '.backup'); fs.mkdirSync(bdir, { recursive: true });
          const backup = join(bdir, `用户版-${ymd(when)}-${hms(when)}-${basename(p)}`); clone(fs, snap, backup);
          const s2 = fs.statSync(p);
          const prev = st[p] || {};
          st[p] = before.open && prev.a ? { m: Math.round(s2.mtimeMs), s: s2.size, a: 1 } : { m: Math.round(s2.mtimeMs), s: s2.size, a: 0, ack: Math.round(s2.mtimeMs) };
          hits.push({ file: p, moved, backup, deleted: !after, open: !!before.open });
        } catch (e) {
          hits.push({ file: p, failed: String(e?.message || e) });
        }
      }
      for (const [p, after] of post) if (!pre.has(p)) st[p] = { m: after.m, s: after.s, a: 1 };   // 新建的
      save();
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch { }
      if (error) { error.fileGuardNotice = noticeText(hits); throw error; }
      return { result, notice: noticeText(hits) };
    });
  }
  guard.isReadonly = (toolName) => READONLY.test(String(toolName || ''));
  guard.isContainer = (toolName) => CONTAINER.test(String(toolName || ''));
  return guard;
}

/** 给 dsh 看的说明（写在工具结果末尾） */
export function noticeText(hits) {
  if (!hits.length) return '';
  const lines = ['⚠ 文件保护（agent-bridge 插件拦下）：下面的文件是用户改过的版本（在你上次写入之后用户又保存过，或者是用户/客户放进来的文件），刚才这次调用把它覆盖或删掉了。插件已经把用户版还原回原文件名：'];
  for (const h of hits) {
    if (h.failed) { lines.push(`- ${h.file}：还原失败（${h.failed}），用户版可能已丢，马上告诉用户，并去 .backup/ 和 PowerPoint/Word「还原为 → 浏览所有版本」里找。`); continue; }
    lines.push(h.open ? `- ${h.file}（用户正在 Word/PowerPoint/Excel 里开着它，不能在打开时换掉，否则对方一放映/翻页就崩；原文件已还原，另存一份在 ${h.backup}）` : `- ${h.file}（用户版，已还原；另存一份在 ${h.backup}）`);
    lines.push(h.deleted ? '  你这次是把它删掉/改名了，已撤回。' : `  你这次写出的内容 → ${h.moved}`);
  }
  lines.push(
    '接下来必须这样做：',
    '1. 先比对用户版和你的版本，逐页/逐段找出用户改了什么，在回复里一句话告诉用户。',
    '2. 把用户的改动并进你的生成脚本或改法之后再写原文件；能直接在用户版上做增量修改的，就在用户版上改。',
    '3. 每个用户版只拦这一次：你下一次写这个文件会放行，所以一定要先并入，不要直接重跑脚本覆盖。也不要删除、改名用户版来绕开。',
    '4. 并完、确认无误后，可以删掉「-dsh新版-」那份。',
    '5. 标着「正在开着」的文件：开着期间每次覆盖都会被拦。把新版另存成新文件名交给用户；要覆盖原文件，先请用户在 Office 里保存并关掉它。',
  );
  return lines.join('\n');
}

/** 把说明接到工具结果末尾（结果是 { content: [...] } 时追加一段文字；其他形状原样返回） */
export function appendNotice(result, notice) {
  if (!notice) return result;
  if (result && typeof result === 'object' && Array.isArray(result.content)) return { ...result, content: [...result.content, { type: 'text', text: '\n\n' + notice }] };
  return result;
}

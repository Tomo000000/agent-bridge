/**
 * dsh-agent-bridge
 *
 * 给 dsh 的 AI 两个工具：
 *   - ask_claude：在项目文件夹里后台跑一次 `claude -p`，派活或复核，等它做完把汇报交回 dsh。
 *   - claude_usage：看 Claude 额度（5 小时 / 每周），以及现在能不能派活（≥ 90% 不派）。
 *   - ask_antigravity：写文本的活派给 Antigravity（lib/antigravity.js）。
 * 另有运行时上下文 dsh-agent-bridge-review（review-guard.js）：项目里有复核后又改过的交付文件时，提醒 dsh 发之前先派 Claude 复核。
 *
 * 权限（2026-11-12 实测定的）：--permission-mode acceptEdits + 沙箱。
 *   项目文件夹里能改文件、能跑命令；文件夹外写不进去（Write 被拒、命令被 Seatbelt 拦），联网被拦。
 *   只写 --allowedTools Write 不行：那样能写到项目外面。
 * 额度：~/.claude.json 的缓存不常刷新；每次 claude -p 的 stream-json 里有一条 rate_limit_event（实时），
 *   写进 ~/.dsh/agent-bridge/usage.json，读的时候两份取较新的。
 * 状态文件 ~/.dsh/agent-bridge/state.json（working/idle）留给第 4 步桌宠送文件动画用。
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { readFile, writeFile, mkdir, stat, appendFile, rename, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, isAbsolute, normalize, dirname, resolve } from 'node:path';
import { createReviewGuard, sessionIdOf, cwdOf } from './review-guard.js';
import { createFileGuard, appendNotice } from './file-guard.js';
import { CARD_SPEC, parseCard, describeStep } from './card.js';
import { saveReport, activity, report as readReport } from './activity.js';
import { askAntigravity, agUsage } from './antigravity.js';
import { APPS, openApp } from './presence.js';
import { callScope, createWaitGate, keyOf, blockedResult, waitNotice, isUserMessage } from './wait-user.js';

// 三只桌宠的头像：各自项目里女仆装的 idle 帧（助手动态顶部状态条用）
const AVATARS = {
  dsh: join(homedir(), 'tools', 'dsh-whale-chan', 'media', 'frames', 'maid', 'idle.webp'),
  claude: join(homedir(), 'tools', 'claude-chan-pet', 'media', 'float', 'maid', 'idle.webp'),
  antigravity: join(homedir(), 'tools', 'antigravity-pet', 'media', 'frames', 'maid', 'idle.webp'),
};

export const name = 'dsh-agent-bridge';
export const inject = ['tools'];

export const GATE_PCT = 90;
const STALE_MS = 30 * 60 * 1000;
const SANDBOX = { sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } };
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
// docx MCP 只放行只读的（2026-11-12 第一次真实复核时 read_document/read_comments 被拦）
export const READONLY_MCP = ['mcp__docx__read_document', 'mcp__docx__read_comments', 'mcp__docx__get_document_info', 'mcp__docx__search_text',
  'mcp__docx__read_footnotes', 'mcp__docx__read_header_footer', 'mcp__docx__list_images', 'mcp__docx__get_page_layout'];

// ---------------- 额度 ----------------

/** ~/.claude.json 的 cachedUsageUtilization → 统一格式（百分比 0–100，重置时间 ms）。 */
export function fromCache(c) {
  const u = c && c.utilization;
  if (!u) return null;
  const w = (x) => (x && typeof x.utilization === 'number' ? { pct: Math.round(x.utilization), resetsAt: Date.parse(x.resets_at) || null } : null);
  const r = { fiveHour: w(u.five_hour), sevenDay: w(u.seven_day), fetchedAtMs: Number.isFinite(c.fetchedAtMs) ? c.fetchedAtMs : 0, source: 'claude-code-cache' };
  return r.fiveHour || r.sevenDay ? r : null;
}

/** stream-json 的 rate_limit_event.rate_limit_info → 统一格式。utilization 是 0–1，resetsAt 是秒。 */
export function fromRateEvent(info, now = Date.now()) {
  const u = info && info.unifiedWindows;
  if (!u) return null;
  const w = (x) => (x && typeof x.utilization === 'number' ? { pct: Math.round(x.utilization * 100), resetsAt: x.resetsAt ? x.resetsAt * 1000 : null } : null);
  const r = { fiveHour: w(u.five_hour), sevenDay: w(u.seven_day), fetchedAtMs: now, source: 'ask_claude' };
  return r.fiveHour || r.sevenDay ? r : null;
}

export function freshest(...xs) {
  return xs.filter(Boolean).sort((a, b) => b.fetchedAtMs - a.fetchedAtMs)[0] || null;
}

/** 过了重置时间的窗口按 0 算。 */
const livePct = (w, now) => (!w ? null : w.resetsAt && w.resetsAt <= now ? 0 : w.pct);

/** 额度闸门：5 小时或每周 ≥ 90% 不派。没数据或数据旧不拦，但标出来。 */
export function gate(u, now = Date.now()) {
  if (!u) return { ok: true, known: false, note: '读不到 Claude 额度数据，按可以派处理。' };
  const five = livePct(u.fiveHour, now), week = livePct(u.sevenDay, now);
  const ageMin = Math.max(0, Math.round((now - u.fetchedAtMs) / 60000));
  const over = [five >= GATE_PCT && `5 小时 ${five}%`, week >= GATE_PCT && `每周 ${week}%`].filter(Boolean);
  const fmt = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const resetAt = over.length ? Math.max(...[five >= GATE_PCT && u.fiveHour.resetsAt, week >= GATE_PCT && u.sevenDay.resetsAt].filter(Boolean)) : null;
  return {
    ok: over.length === 0, known: true, fiveHourPct: five, weekPct: week,
    fiveHourResetsAt: u.fiveHour?.resetsAt ? fmt(u.fiveHour.resetsAt) : null, weekResetsAt: u.sevenDay?.resetsAt ? fmt(u.sevenDay.resetsAt) : null,
    ageMinutes: ageMin, stale: now - u.fetchedAtMs > STALE_MS, source: u.source,
    note: over.length ? `Claude 额度 ${over.join('、')}，已到 ${GATE_PCT}% 闸门，不派活；${resetAt ? fmt(resetAt) + ' 后重置。' : ''}dsh 自己做完并标"未经 Claude 复核"，重置后补复核。`
      : now - u.fetchedAtMs > STALE_MS ? `额度数据是 ${ageMin} 分钟前的，可能偏低。` : '',
  };
}

export async function readUsage(home = homedir(), dataDir = join(home, '.dsh', 'agent-bridge')) {
  let a = null, b = null;
  try { a = fromCache(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).cachedUsageUtilization); } catch { }
  try { b = JSON.parse(await readFile(join(dataDir, 'usage.json'), 'utf8')); if (!b || !b.fetchedAtMs) b = null; } catch { }
  return freshest(a, b);
}

async function writeJson(file, v) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await writeFile(tmp, JSON.stringify(v, null, 1));
  await rename(tmp, file);
}

// ---------------- 派活 ----------------

/** 项目文件夹：绝对路径或 ~/ 开头、存在、是文件夹；不能是主目录或根目录。 */
export async function resolveCwd(raw, home = homedir()) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: '缺少 cwd（项目文件夹的绝对路径）' };
  let p = raw.trim();
  if (p === '~' || p.startsWith('~/')) p = join(home, p.slice(1));
  if (!isAbsolute(p)) return { error: `cwd 必须是绝对路径或以 ~/ 开头：${raw}` };
  p = normalize(p).replace(/\/+$/, '') || '/';
  if (p === '/' || p === home) return { error: '不能在主目录或根目录派活，cwd 要是具体的项目文件夹' };
  const st = await stat(p).catch(() => null);
  if (!st || !st.isDirectory()) return { error: `文件夹不存在：${p}` };
  return { path: p };
}

const HEAD = {
  do: [
    '你是 Claude Code。用户的另一个助手 dsh（DeepSeek）把下面这件活派给你。',
    '用户现在不在线，不能回答问题：信息不够时按最稳妥的理解去做，并在汇报里写明你的假设。',
    '只改当前项目文件夹里的文件；改客户原件前先备份到项目的 .backup/。',
    '做完用中文汇报，dsh 会转告用户：1) 做了什么、结论；2) 改了哪些文件（绝对路径）；3) 没做完的、需要用户决定的事。',
  ],
  review: [
    '你是 Claude Code。用户的另一个助手 dsh（DeepSeek）做完了一份成品，派你复核。',
    '用户现在不在线，不能回答问题。逐项核对。任务单没说只读时：明确的错误直接改在文件里（改原件前先备份到项目的 .backup/），拿不准的只列出来不改。',
    '做完用中文汇报，dsh 会转告用户：1) 总体结论（能不能交）；2) 改了什么，每条写"原来 → 现在，为什么"；3) 拿不准、需要用户决定的地方。',
  ],
};
// 2026-11-19：后台没人点「允许」，cd/变量/env 前缀/>/管道拼成一行的 Bash 会被拒（Claude 再换写法，白跑一步）。开头就告诉它能过的写法。
const BASH_RULE = 'Bash 一次只跑一条命令，路径写全：不用 cd，不设变量，不在命令前加 PYTHONPATH= 之类的环境变量，不用 > 或 heredoc 写文件，不用管道和 && ; 串多步。结果直接打印出来看；要存文件就用 Write 工具。需要额外模块路径时在脚本里用 sys.path.insert。';
const PRIORITY = '下面任务单里的要求（比如只读、不改文件、字数、格式）和上面冲突时，以任务单为准。';
export function buildPrompt(kind, task, tmpDir) {
  return (HEAD[kind] || HEAD.do).concat(CARD_SPEC, BASH_RULE, PRIORITY).join('\n') + (tmpDir ? `\n临时脚本和中间文件放 ${tmpDir}（跑完会自动删），别放 /tmp。写文件一律用 Write 工具，再用 Bash 运行；Bash 里用 > 或 heredoc 写文件会被拦。` : '') + '\n\n---- 任务单 ----\n' + String(task).trim() + '\n';
}

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// effort：用户 2026-12-03 同意加，只在用户点名时传；不传 = 默认强度（质量优先的规矩不变）。
// access:'full'（用户 2026-12-07 定「项目文件夹内全权」）：只在用户点名的那一次放宽。沙箱照开（项目外仍只能读），
// 另放行所有 Bash（沙箱里）、docx 全部工具（含写）、WebFetch/WebSearch 上网查资料。
export const FULL_TOOLS = ['Bash', 'mcp__docx', 'WebFetch', 'WebSearch'];
export function claudeArgs(tmpDir, mcpJson, effort, model, full = false) {
  return ['-p', ...(model ? ['--model', model] : []), ...(CLAUDE_EFFORTS.includes(effort) ? ['--effort', effort] : []), '--permission-mode', 'acceptEdits', '--settings', JSON.stringify(SANDBOX), '--output-format', 'stream-json', '--verbose',
    '--allowedTools', ...READONLY_MCP, ...(full ? FULL_TOOLS : []), ...(tmpDir ? ['--add-dir', tmpDir] : []),
    ...(mcpJson ? ['--strict-mcp-config', '--mcp-config', mcpJson] : [])];
}

/**
 * 只带用户自己配的 MCP（~/.claude.json 全局 + 该项目的，和项目里的 .mcp.json），
 * 去掉 claude.ai 连接器和插件带的（Claude Docs、easel 之类，复核用不上）。
 * 2026-11-12 实测：每轮少约 3k token（51.4k → 48.3k），复核结论一样。读不到就返回 null，照旧全带。
 */
export async function userMcpConfig(home, cwd) {
  try {
    const d = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'));
    let proj = {};
    try { proj = JSON.parse(await readFile(join(cwd, '.mcp.json'), 'utf8')).mcpServers || {}; } catch { }
    const servers = { ...(d.mcpServers || {}), ...(d.projects?.[cwd]?.mcpServers || {}), ...proj };
    return Object.keys(servers).length ? JSON.stringify({ mcpServers: servers }) : null;
  } catch { return null; }
}

/** 逐行吃 stream-json，攒出最终结果。 */
export function createCollector(now = () => Date.now(), onStep = null) {
  const files = new Set(), pending = new Map();   // tool_use id → 文件；等 tool_result 没报错才算改过
  let result = null, usage = null, sessionId = null;
  return {
    line(l) {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.session_id) sessionId = e.session_id;
      if (e.type === 'rate_limit_event') usage = fromRateEvent(e.rate_limit_info, now()) || usage;
      if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
        for (const c of e.message.content) if (c.type === 'tool_use' && onStep) { try { onStep(describeStep(c.name, c.input || {})); } catch { } }
        for (const c of e.message.content) if (c.type === 'tool_use' && EDIT_TOOLS.has(c.name) && (c.input?.file_path || c.input?.notebook_path)) pending.set(c.id, c.input.file_path || c.input.notebook_path);
      }
      if (e.type === 'user' && Array.isArray(e.message?.content)) {
        for (const c of e.message.content) if (c.type === 'tool_result' && pending.has(c.tool_use_id)) { if (!c.is_error) files.add(pending.get(c.tool_use_id)); pending.delete(c.tool_use_id); }
      }
      if (e.type === 'result') result = e;
    },
    get result() { return result; }, get usage() { return usage; }, get sessionId() { return sessionId; }, get files() { return [...files]; },
  };
}

/**
 * 跑一次 claude -p。spawnFn 可替换（测试用）。
 * 返回 { code, stderr, collector, timedOut, aborted }。
 */
export function runClaude({ claudePath, cwd, prompt, timeoutMs, signal, tmpDir, mcpJson, effort, model, full, extraEnv, onStep, spawnFn = spawn, env = process.env }) {
  return new Promise((done) => {
    const PATH = [env.PATH, '/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local/bin')].filter(Boolean).join(':');
    const child = spawnFn(claudePath, claudeArgs(tmpDir, mcpJson, effort, model, full), { cwd, env: { ...env, ...extraEnv, PATH }, stdio: ['pipe', 'pipe', 'pipe'] });
    const col = createCollector(undefined, onStep);
    let buf = '', stderr = '', timedOut = false, aborted = false, finished = false;
    const kill = () => { try { child.kill('SIGTERM'); } catch { } setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, 5000).unref?.(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => { aborted = true; kill(); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { col.line(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const finish = (code) => {
      if (finished) return; finished = true;
      clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort);
      if (buf.trim()) col.line(buf);
      done({ code, stderr, collector: col, timedOut, aborted });
    };
    child.on('error', (e) => { stderr += String(e?.message || e); finish(-1); });
    child.on('close', (code) => finish(code));
    child.stdin.end(prompt);
  });
}

export async function askClaude(args, opts = {}) {
  const home = opts.home || homedir();
  const dataDir = opts.dataDir || join(home, '.dsh', 'agent-bridge');
  const input = typeof args === 'object' && args !== null ? args : {};
  const kind = input.kind === 'review' ? 'review' : 'do';
  if (typeof input.task !== 'string' || input.task.trim().length < 20) {
    return { ok: false, code: 'bad-task', message: '任务单太短。要写清：目标、文件绝对路径、已经做了什么、要 Claude 做什么。' };
  }
  const r = await resolveCwd(input.cwd, home);
  if (r.error) return { ok: false, code: 'invalid-cwd', message: r.error };
  const cwd = r.path;

  // Fable（用户 2026-12-03 要求：同 Carbon，只在用户点名时用）：走 Console API key 按量计费，不占订阅额度，所以不过额度闸门。
  const fable = String(input.model || '').toLowerCase() === 'fable';
  let fableEnv;
  if (fable) {
    const keyFile = opts.fableKeyFile || join(home, '.config', 'claude-fable', 'key');
    const key = (await readFile(keyFile, 'utf8').catch(() => '')).trim();
    if (!key) return { ok: false, code: 'no-fable-key', message: `没有 Fable 用的 API key（${keyFile}）。告诉用户：复制 Console 的 key 后在终端跑 pbpaste > ${keyFile}` };
    fableEnv = { ANTHROPIC_API_KEY: key };
  }
  const g = gate(await readUsage(home, dataDir));
  if (!fable && !g.ok && input.ignoreQuota !== true) return { ok: false, code: 'quota', message: g.note, usage: g };

  const stateFile = join(dataDir, 'state.json');
  const started = Date.now();
  const task = input.task.trim().split('\n').find((l) => l.trim())?.trim().slice(0, 80) || '';
  const working = { status: 'working', kind, cwd, since: started, task, step: '开始', steps: 0 };
  let q = Promise.resolve();   // 状态写入排队，免得晚到的进度把最后的 idle 盖掉
  const put = (v) => (q = q.then(() => writeJson(stateFile, v)).catch(() => { }));
  await put({ ...working });
  let lastWrite = 0;
  const onStep = (step) => {   // 卡片进行中显示"正在 读 xxx.docx"；最多每 0.5 秒写一次
    working.step = step; working.steps++;
    const t = Date.now(); if (t - lastWrite < 500) return; lastWrite = t;
    put({ ...working });
  };
  let run, tmpDir;
  try {
    await mkdir(join(dataDir, 'tmp'), { recursive: true });
    tmpDir = await mkdtemp(join(dataDir, 'tmp', 'run-'));
    run = await runClaude({
      claudePath: opts.claudePath || 'claude', cwd, prompt: buildPrompt(kind, input.task, tmpDir), tmpDir, effort: input.effort, full: input.access === 'full', model: fable ? (opts.fableModel || 'claude-fable-5-2') : undefined, extraEnv: fableEnv,
      mcpJson: opts.mcpJson !== undefined ? opts.mcpJson : await userMcpConfig(home, cwd),
      timeoutMs: opts.timeoutMs || 30 * 60 * 1000, signal: opts.signal, spawnFn: opts.spawnFn, onStep,
    });
  } finally {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => { });
    await put({ status: 'idle', kind, cwd, since: Date.now(), lastStarted: started });
  }
  const col = run.collector, res = col.result, secs = Math.round((Date.now() - started) / 1000);
  const changed = col.files.filter((f) => !tmpDir || !resolve(f).startsWith(tmpDir + '/'));   // 临时文件夹里的不算
  if (col.usage && !fable) await writeJson(join(dataDir, 'usage.json'), col.usage).catch(() => { });
  const usageAfter = col.usage ? gate(col.usage) : null;
  const out = {
    kind, cwd, durationSec: secs, sessionId: col.sessionId, filesChanged: changed,
    ...(fable ? { model: opts.fableModel || 'claude-fable-5-2', costUsd: typeof res?.total_cost_usd === 'number' ? Math.round(res.total_cost_usd * 100) / 100 : undefined, billing: 'Console API 按量计费（不占订阅额度）' } : {}),
    permissionDenials: (res?.permission_denials || []).map((d) => ({ tool: d.tool_name, input: JSON.stringify(d.tool_input ?? '').slice(0, 200) })),
    usageAfter: !fable && usageAfter && { fiveHourPct: usageAfter.fiveHourPct, weekPct: usageAfter.weekPct },
    resumeHint: col.sessionId ? `用户想在 Claude Code 里接着这次对话：在 ${cwd} 里运行 claude -r ${col.sessionId}` : undefined,
  };
  const ret = finishAsk(run, res, out, opts);
  // 汇报全文存本机（侧边栏"助手动态"点开看）；runs.jsonl 只记摘要
  await saveReport(dataDir, started, { dir: 'dsh->claude', task: input.task.trim().slice(0, 2000), ...ret }).catch(() => { });
  await appendFile(join(dataDir, 'runs.jsonl'), JSON.stringify({ id: started, at: started, dir: 'dsh->claude', kind, cwd, task, secs, ...(fable ? { model: 'fable' } : {}), sessionId: col.sessionId, ok: ret.ok, code: ret.code || '', files: changed.length }) + '\n').catch(() => { });
  return ret;
}

function finishAsk(run, res, out, opts) {
  if (run.aborted) return { ok: false, code: 'canceled', message: '已取消，Claude 那边也停了。', ...out };
  if (run.timedOut) return { ok: false, code: 'timeout', message: `Claude ${Math.round((opts.timeoutMs || 1800000) / 60000)} 分钟没做完，已停止。已改的文件见 filesChanged。`, ...out };
  if (!res) return { ok: false, code: 'no-result', message: `claude 没有正常结束（退出码 ${run.code}）。${run.stderr.trim().slice(-800)}`, ...out };
  if (res.is_error) {
    const limited = res.api_error_status === 429 || /limit|额度|usage/i.test(String(res.result || ''));
    return { ok: false, code: limited ? 'claude-limit' : 'claude-error', message: String(res.result || res.subtype || '出错'), ...out };
  }
  const { card, report } = parseCard(res.result);
  return { ok: true, card, report, ...out };
}

// ---------------- 工具 ----------------

export const waitGate = createWaitGate();

/** 派活工具外面包一层：还在等用户回答就不派；结果里有要用户定的事就记下，并在结果里写明先停下。 */
/** 正在跑 run_code 的会话（会话 id 或文件夹 → 层数） */
export const ptcActive = new Map();
export const PTC_REFUSAL = {
  ok: false, code: 'use-direct',
  message: '这次没派：ask_claude / ask_antigravity 被包在 run_code 脚本里了。run_code 最多 10 分钟就会连派单一起掐掉（结果是 canceled、什么都拿不到）。请退出脚本，直接调用 ask_claude / ask_antigravity 这个工具本身，任务单原样再发一次；直接调用可以等 21–31 分钟。',
};

export function gated(who, run, gate = waitGate, { refuseInPtc = false } = {}) {
  return async (args, exec) => {
    const scope = callScope.getStore() || {};
    if (refuseInPtc && scope.inPtc) return PTC_REFUSAL;   // 2026-12-07 起 run_code 时限已在 dsh 配置里放到 40/45 分钟，默认不再拦
    const key = keyOf(sessionIdOf(exec) || scope.sid, args?.cwd || scope.cwd);
    const p = gate.check(key);
    if (p) return blockedResult(p);
    const res = await run(args, exec);
    if (res && res.ok) {
      const qs = gate.note(key, who, res.card);
      if (qs.length) return { ...res, waitForUser: true, instruction: waitNotice(who, qs) };
    }
    return res;
  };
}

export function buildTools(ctx, config = {}) {
  const timeoutMs = Math.max(1, +config.timeoutMinutes || 30) * 60 * 1000;
  const render = (_a, v) => [{ type: 'text', text: JSON.stringify(v) }];
  const ask = {
    name: 'ask_claude',
    description: [
      '把活派给 Claude Code，或请它复核你做好的成品。它在项目文件夹里后台运行，做完把中文汇报交回来（可能要几分钟）。',
      '何时用：Word 修订痕迹（红线）、跨多个文件的代码改动、需要法律或专业判断的结论、你改两次仍不对的问题 → kind:"do"；',
      '交付给客户或老师的成品，你做完后 → kind:"review"；主人说准备发了、要你再复核/核对、或问 Claude 审过没时，也要把当前最新版派 review（你自己核不能代替，改过的版本要重审）。用户说"这个给 Claude"就派，说"不用复核"就不派。',
      'Claude 是全新会话，只看得到任务单和项目 AGENTS.md：任务单要写清 目标、相关文件的绝对路径、你已经做了什么、要 Claude 做什么、交付要求（格式/字数/老师或客户的要求）。',
      '额度到 90% 时会拒绝（code:"quota"），这时你自己做完并告诉用户"未经 Claude 复核"。',
      '返回结果会在对话里直接显示成 Claude 的卡片（结论、改动对照、要用户定的事、改过的文件、Claude 原话），用户已经看到了：你只回一句话，比如"Claude 改了 3 处，有 1 件要你定，见上面卡片"，不要复述改动、不要转述 report。',
      'card.decisions 非空（返回里有 waitForUser:true）= Claude 有事要用户定：这一轮到此为止，只回一句话等用户回答，不要接着派 Antigravity 或再派 Claude，也不要替用户选；用户回话前再派会被拒（code:"waiting-user"）。',
      'report 和 card 仍然给你看全，用来写 NEXT.md、接着干活。permissionDenials 非空说明有操作被拦，要告诉用户。',
    ].join(''),
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['do', 'review'], description: 'do=派活，review=复核成品' },
        cwd: { type: 'string', description: '项目文件夹的绝对路径（或 ~/ 开头），Claude 在这里运行，只能改这里面的文件' },
        task: { type: 'string', description: '任务单：目标、文件绝对路径、已做了什么、要 Claude 做什么、交付要求' },
        model: { type: 'string', enum: ['fable'], description: '换成 Claude Fable 5.2（更强，但按 API 价格单独花钱，一次起步约 0.2 美元以上）。只有用户点名（"用 fable""给 Fable 做"）时填 fable；用户没说就不填，用默认模型走订阅。返回里有 costUsd = 这次花了多少美元，回话时顺带说一句。' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: '思考强度，只管这一次。不填 = Claude 默认强度（平时一律不填，质量优先）。只有用户点名时才填（"用 max""强度调到最高"→max，"xhigh"→xhigh，"低强度就行"→low 等），不要自己为了省额度降。' },
        ignoreQuota: { type: 'boolean', description: '只有用户明确说额度高也要派时才传 true' },
        access: { type: 'string', enum: ['full'], description: '给 Claude（含 Fable）项目文件夹内全权：随便跑命令、改 Word（docx 写工具）、上网查资料；项目文件夹外仍只能读。只有用户这一次点名（"给它全权""放开权限""让它自己装/自己跑"）时填 full，只管这一次；用户没说就不填。可与 model:"fable" 同时用。' },
      },
      required: ['kind', 'cwd', 'task'],
    },
    output: { schema: { type: 'object', additionalProperties: true }, render },
    timeoutMs: timeoutMs + 60 * 1000,
    execute: gated('claude', async (args, exec) => {
      try { return await askClaude(args, { claudePath: config.claudePath || 'claude', timeoutMs, signal: exec?.signal }); }
      catch (e) { return { ok: false, code: 'internal', message: e instanceof Error ? e.message : String(e) }; }
    }, config.waitGate || waitGate, { refuseInPtc: config.refuseInPtc === true }),
  };
  const usage = {
    name: 'claude_usage',
    description: '看 Claude 额度（5 小时 / 每周的百分比和重置时间），以及现在能不能派活给 Claude（ok=false 表示已到 90% 闸门）。派活前不用单独调，ask_claude 自己会查。没到 90% 就照常派，不要劝用户省额度，也不要估算还能派几次（每次消耗差别很大）。stale=true 时数据偏旧，实际可能更高，照实告诉用户是多久前的数。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: { type: 'object', additionalProperties: true }, render },
    timeoutMs: 10_000,
    async execute() { return gate(await readUsage()); },
  };
  const agTimeoutMs = Math.max(1, +config.antigravityTimeoutMinutes || 20) * 60 * 1000;
  const ag = {
    name: 'ask_antigravity',
    description: [
      '把写文本的活派给 Antigravity（Gemini），它写文字比你好（用户 2026-11-17 定）。成段的文字成品都给它写：文书、邮件、信件、说明、通知、润色稿、改写稿、长段落的初稿。',
      '不给它：法律或专业判断的结论、Word 修订痕迹、改代码（这些给 Claude）；短于两三句的、纯提取/翻译初稿/格式统一（你自己做）。交给客户或老师的成品，它写完仍按规矩派 Claude 复核。',
      '它能自己读桌面（~/Desktop）下的纯文本文件（.md、.txt 等）和 Word（.docx）：任务单里写绝对路径即可。PDF/Excel 和桌面以外的文件它读不了，这些要你把需要的文字提出来贴进任务单。任务单写清 要写什么、给谁看、语气、格式、字数。它只回文字，不写文件，要存成文件由你来写。',
      '返回结果会在对话里显示成 Antigravity 的卡片（含全文），用户已经看到：你只回一句话，比如"Antigravity 写好了，见上面卡片"，不要复述全文。report 是成品全文，供你存文件或接着用。',
      '返回里的 model 是实际用的模型，跟用户说用了哪个模型时照它说。'+
      '返回里有 waitForUser:true = 它有事要用户定，先停下等用户回答；code:"waiting-user" = 之前 Claude 或它问的事用户还没答，这次没派，只回一句话等用户。',
      'code:"not-running" = Antigravity 没开（只在本机没装 agy 命令行版时会出现）；"stalled" = 它几分钟没动静；"not-logged-in" = 要用户在终端跑一次 agy 登录。这几种情况告诉用户一句，然后你自己写。',
    ].join(''),
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: '当前项目文件夹的绝对路径（或 ~/ 开头），用来记录是哪个项目的活' },
        task: { type: 'string', description: '任务单：要写什么、给谁看、语气/格式/字数，以及所需材料的原文' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: '思考强度，只管这一次。不填 = 默认 High。只有用户点名强度时才填（"用 xhigh""强度调高/最高"→xhigh，"中等"→medium，"低强度就行"→low）；用户没说就不填。Carbon 没有 xhigh，会自动用 high。' },
        model: { type: 'string', enum: ['neon', 'carbon'], description: '用哪个 Gemini 模型。不填 = 默认的 Gemini 4 Neon。只有用户点名要 Carbon（"用 carbon""给 Gemini 4 Carbon 写"）时填 carbon；用户没说就不填。' },
        access: { type: 'string', enum: ['full'], description: '给 Antigravity（Neon 或 Carbon）项目文件夹内全权：这一次可以直接在项目文件夹里写文件、跑命令、上网，成品它自己存。只有用户这一次点名（"给它全权""让它自己改/自己存"）时填 full；用户没说就不填（平时只读，成品由你写）。只对命令行版生效。' },
      },
      required: ['cwd', 'task'],
    },
    output: { schema: { type: 'object', additionalProperties: true }, render },
    timeoutMs: agTimeoutMs + 60 * 1000,
    execute: gated('antigravity', async (args, exec) => {
      try { return await askAntigravity(args, { timeoutMs: agTimeoutMs, signal: exec?.signal, model: config.antigravityModel || undefined, cliModel: config.antigravityCliModel || undefined, carbonModel: config.antigravityCarbonModel || undefined }); }
      catch (e) { return { ok: false, code: 'internal', message: e instanceof Error ? e.message : String(e) }; }
    }, config.waitGate || waitGate, { refuseInPtc: config.refuseInPtc === true }),
  };
  return config.antigravity === false ? [ask, usage] : [ask, usage, ag];
}

/** 只放本机同源的请求（同 dsh-attention-health 的做法）。 */
export function isLocalRequest(req) {
  const h = req?.headers ?? {}, host = String(h.host ?? '').toLowerCase();
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
  if (String(h['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false;
  if (typeof h.origin === 'string' && h.origin) { try { if (new URL(h.origin).host.toLowerCase() !== host) return false; } catch { return false; } }
  const ip = String(req?.socket?.remoteAddress ?? '');
  return !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/**
 * 本地接口（只放本机同源）：
 * GET /agent-bridge/progress → state.json（卡片进行中每 2 秒来取一次；?who=antigravity 读 ag-job.json）
 * GET /agent-bridge/activity → 侧边栏"助手动态"（两边正在做的 + 今天的记录 + 额度）
 * GET /agent-bridge/report?id= → 一份汇报全文
 */
export async function handleProgress(req, res, dataDir = join(homedir(), '.dsh', 'agent-bridge'), usageReader = async () => gate(await readUsage(homedir(), dataDir)), agUsageReader = () => agUsage()) {
  const send = (code, v) => { const b = JSON.stringify(v); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(b) }); res.end(b); };
  if (!isLocalRequest(req)) return send(403, { ok: false, error: 'forbidden' });
  const url = new URL(req.url ?? '/', 'http://127.0.0.1'), path = url.pathname;
  if (path === '/agent-bridge/activity') return send(200, await activity(dataDir, usageReader, Date.now(), agUsageReader));
  if (path === '/agent-bridge/open') {   // 助手动态里点一下跳到 VS Code / Antigravity（只收 POST）
    if (req.method !== 'POST') return send(405, { ok: false, error: 'POST only' });
    const who = url.searchParams.get('who');
    if (!APPS[who]) return send(400, { ok: false, error: 'bad who' });
    return send(200, { ok: await openApp(who, url.searchParams.get('cwd') || '') });
  }
  const av = /^\/agent-bridge\/avatar\/(dsh|claude|antigravity)\.webp$/.exec(path);   // 三只桌宠的头像（女仆装 idle 帧，前端裁头部）
  if (av) {
    try { const b = await readFile(AVATARS[av[1]]); res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'max-age=3600', 'content-length': b.length }); return res.end(b); }
    catch { return send(404, { ok: false, error: 'no avatar' }); }
  }
  if (path === '/agent-bridge/report') { const r = await readReport(dataDir, url.searchParams.get('id')); return send(r ? 200 : 404, r ? { ok: true, report: r } : { ok: false, error: 'not found' }); }
  if (path !== '/agent-bridge/progress') return send(404, { ok: false, error: 'unknown path' });
  const stateFile = url.searchParams.get('who') === 'antigravity' ? 'ag-job.json' : 'state.json';
  try { send(200, { ok: true, ...JSON.parse(await readFile(join(dataDir, stateFile), 'utf8')), now: Date.now() }); }
  catch { send(200, { ok: true, status: 'idle', now: Date.now() }); }
}

export function apply(ctx, config = {}) {
  for (const t of buildTools(ctx, config)) ctx.effect(() => ctx.tools.register(t), `${name}: ${t.name} tool`);
  // 卡片读进度的本地接口。webServer 可能比本插件晚起来，所以用 ctx.inject 等它（dsh-attention-health 踩过）。
  if (typeof ctx.inject === 'function') ctx.inject(['webServer'], (scope) => {
    try { scope.effect(() => scope.webServer.register({ kind: 'prefix', path: '/agent-bridge', handler: (req, res) => { handleProgress(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { } }); } })); }
    catch (e) { console.error('[agent-bridge] 进度接口注册失败：', e?.message ?? e); }
  });
  // 会话 id → 项目文件夹（从会话事件的 header.cwd 记下来）：复核提醒和文件保护都用
  const cwds = new Map();
  if (typeof ctx.on === 'function') ctx.effect(() => ctx.on('session/event', (session, event) => {
    try {
      const id = session && String(session.header?.id || session.id || ''), cwd = session?.header?.cwd || session?.cwd;
      if (id && typeof cwd === 'string') { cwds.set(id, cwd); if (cwds.size > 200) cwds.delete(cwds.keys().next().value); }
      if (isUserMessage(event)) (config.waitGate || waitGate).userReplied(id, typeof cwd === 'string' ? cwd : cwds.get(id));   // 用户回话了，解除"等用户回答"
    } catch { }
  }), `${name}: session cwd`);
  // 把会话 id / 文件夹传给派活工具（工具 execute 里不一定拿得到），用于"等用户回答"
  // 同时记下哪些会话正在跑 run_code：run_code 最多 10 分钟就连里面的派单一起掐掉（2026-12-07 三次 canceled），派单必须直接调
  if (typeof ctx.on === 'function') ctx.effect(() => ctx.on('tools/execute', async (exec, next) => {
    const nm = exec?.name;
    if (nm === 'run_code') {
      let k; try { k = sessionIdOf(exec) || cwdOf(exec); } catch { }
      if (!k) return next();
      ptcActive.set(k, (ptcActive.get(k) || 0) + 1);
      try { return await next(); } finally { const n = (ptcActive.get(k) || 1) - 1; if (n > 0) ptcActive.set(k, n); else ptcActive.delete(k); }
    }
    if (nm !== 'ask_claude' && nm !== 'ask_antigravity') return next();
    let sid, cwd; try { sid = sessionIdOf(exec); cwd = cwdOf(exec) || cwds.get(sid); } catch { }
    const inPtc = !!((sid && ptcActive.get(sid)) || (cwd && ptcActive.get(cwd)));
    return callScope.run({ sid, cwd, inPtc }, () => next());
  }), `${name}: wait-user scope`);
  // 文件保护（2026-11-27）：工具调用把用户改过的 Office 文件盖掉时，还原用户版、助手的输出挪到旁边，并告诉 dsh 先并入
  if (config.fileGuard !== false && typeof ctx.on === 'function') {
    const fileGuard = createFileGuard();
    ctx.effect(() => ctx.on('tools/execute', async (exec, next) => {
      if (fileGuard.isReadonly(exec?.name) || fileGuard.isContainer(exec?.name)) return next();
      let root; try { root = cwdOf(exec) || cwds.get(sessionIdOf(exec)); } catch { }
      if (!root) {   // 取不到会话文件夹：记一次调用对象的结构，方便排查（只记键名，不记内容）
        if (!fileGuard.warned) {
          fileGuard.warned = true;
          try { writeFileSync(join(homedir(), '.dsh', 'agent-bridge', 'file-guard-debug.json'), JSON.stringify({ at: Date.now(), tool: exec?.name, keys: Object.keys(exec || {}), agent: Object.keys(exec?.agent || {}), session: Object.keys(exec?.agent?.session || {}) })); } catch { }
        }
        return next();
      }
      try {
        const { result, notice } = await fileGuard(root, () => next());
        return appendNotice(result, notice);
      } catch (e) {
        if (e && e.fileGuardNotice) console.error('[agent-bridge] 文件保护：', e.fileGuardNotice);
        throw e;
      }
    }), `${name}: file guard`);
  }
  // 复核提醒：组装提示词时按文件夹查"复核后又改过"的交付文件
  if (config.reviewReminder === false || typeof ctx.inject !== 'function') return;
  const guard = createReviewGuard();
  ctx.inject(['systemPrompt'], (c) => {
    const sp = c.get('systemPrompt');
    if (!sp || typeof sp.context !== 'function') return;
    sp.context({
      name: 'dsh-agent-bridge-review', order: 60,
      text: (context) => { try { return guard(cwdOf(context) || cwds.get(sessionIdOf(context))); } catch { return ''; } },
    });
  });
}

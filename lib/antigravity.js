/**
 * ask_antigravity：dsh 把写文本的活派给 Antigravity（Gemini）。用户 2026-11-17 定："主力写文本，它写文本比较厉害"。
 *
 * 做法（2026-11-17 实测）：
 *   - 派活：`~/.gemini/antigravity/bin/agentapi new-conversation [--model=] --title= <prompt>`，
 *     环境变量 ANTIGRAVITY_LS_ADDRESS=127.0.0.1:<httpPort>、ANTIGRAVITY_CSRF_TOKEN 取自 daemon/hub_*.json。
 *     立刻返回 {"response":{"newConversation":{"conversationId"}}}，活在 Antigravity 后台跑。
 *   - 取结果：轮询 brain/<id>/.system_generated/logs/transcript_full.jsonl；
 *     最后一条 PLANNER_RESPONSE 有 content、没有 tool_calls、status DONE = 做完了，content 就是成品。
 *   - 没有工作区参数，读文件默认卡在等 Antigravity 窗口里点批准。2026-11-18 用户同意：在 ~/.gemini/config/config.json 的
 *     userSettings.globalPermissionGrants.allow 加了 read_file(~/Desktop)（按文件夹放行、含子文件夹、不用重启，实测通过；
 *     改前备份 .backup/gemini-config-20261118.json）。所以桌面下的纯文本文件它能自己读；不许写文件、跑命令（成品交给 dsh 写）。
 *     2026-11-18 又装了 docx 工具（~/.gemini/config/mcp_config.json 的 docx → /usr/local/bin/docx-mcp-server，备份 .backup/gemini-mcp_config-20261118.json），
 *     放行清单加了 8 个只读的 mcp(docx/read_document) 等，实测能读 docx 不卡。注意：Antigravity 跑命令不等批准（实测它自己跑 python 读 docx），
 *     "不跑命令"只靠提示词约束。
 *     卡住（有工具调用、几分钟没动静）就报 stalled。
 *   - 取消只能不再等，Antigravity 那边的对话停不下来。
 *
 * 2026-11-23 改为优先走 Antigravity CLI（~/.local/bin/agy，用户嫌派的活全堆在 Antigravity 左边任务栏）：
 *   - `agy -p <提示词> --output-format stream-json --add-dir ~/Desktop`，工作目录 = 项目文件夹；对话存在 ~/.gemini/antigravity-cli/，
 *     不进桌面版任务栏，也不用桌面版开着。登录与桌面版共用（实测不用再登录）。默认模型 Gemini 4 Neon (High)。
 *   - 输出 NDJSON：init（conversation_id）→ step_update（tool_name + tool_info.parameters；agent_response 的 text_delta）→ result（status SUCCESS + response 全文）。
 *   - 权限写在 ~/.gemini/antigravity-cli/settings.json：allow 读桌面 + docx 8 个读工具；deny command(*)、write_file(*)、read_url(*)。
 *     实测跑命令/写文件直接被拒（不再只靠提示词）。读 docx 一次约 50 秒。
 *   - 取消 = 杀掉 agy 进程（CLI 能真停下）。找不到 agy 时退回下面桌面版 agentapi 的做法。
 */
import { spawn } from 'node:child_process';
import { access, constants as fsc } from 'node:fs';
import { readFile, readdir, writeFile, rename, appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveCwd } from './index.js';
import { parseCard } from './card.js';
import { saveReport } from './activity.js';

export const AG_SPEC = [
  '最后附一个 ```card 代码块（JSON），dsh 界面会把它画成卡片：',
  '{"verdict":"完成|部分完成|没做","summary":"一句话说明写了什么，30 字以内","decisions":[{"question":"要用户定的事","options":["选项一","选项二"]}]}',
  '没有要定的事 decisions 给空数组。代码块之后不要再写字。',
].join('\n');

const HEAD = [
  '你是 Antigravity。用户的另一个助手 dsh（DeepSeek）把下面这件写文本的活派给你，你写完的文字会原样显示给用户。',
  '只能读任务单里给出路径的文件：纯文本（.md .txt 等）用读文件工具，Word（.docx）用 docx 工具里读的那几个（read_document、read_comments、search_text、get_document_info 等）。不要写文件、不要改文档、不要运行命令、不要上网——成品由 dsh 存成文件。材料不够或某个文件读不了时，按最稳妥的理解写，并在末尾一句话写明你的假设。',
  '用户现在不在线，不能回答问题。直接在回复里给出成品全文，不要写开场白、不要解释你怎么写的。',
  '用中文写，除非任务单要求别的语言。',
];
const PRIORITY = '下面任务单里的要求（格式、字数、语气、语言）和上面冲突时，以任务单为准。';
export const MAX_TASK = 200_000;   // agentapi 走命令行参数，macOS 一条命令上限约 1MB

// Claude Code 额度不够时反向派活（用户 2026-11-23 要求）：Claude 写任务单、拿回成品复核后自己存文件
const HEAD_CLAUDE = [
  '你是 Antigravity。用户的另一个助手 Claude Code 额度快用完了，把下面这件活交给你做；你交回的成品由 Claude 复核后存文件、交给用户。',
  HEAD[1].replace('成品由 dsh 存成文件', '成品由 Claude 存成文件'),
  '用户现在不在线，不能回答问题。直接在回复里给出成品全文（要改的文件就给出改后的完整内容或逐条“原文→改为”），不要写开场白、不要解释你怎么做的。拿不准的地方在末尾单列“待确认”。',
  '用中文写，除非任务单要求别的语言。',
];

// access:'full'（用户 2026-12-07 定「项目文件夹内全权」）：这一次允许在项目文件夹里写文件、跑命令（agy --sandbox）、上网。
export const AG_FULL_NOTE = '这次用户给了你全权：可以直接在当前项目文件夹里写文件、跑命令、上网查资料，成品直接存进项目文件夹并写明路径；项目文件夹外的文件只读不改；改已有文件前先复制到项目的 .backup/。上面说的「不写文件、不跑命令」这次不适用。';
export function agFullSettings(cwd, home = homedir()) {
  return { permissions: { allow: [`read_file(${join(home, 'Desktop')})`, `read_file(${cwd})`, `write_file(${cwd})`, 'command(*)', 'read_url(*)', 'mcp(docx/*)'], deny: [] } };
}
export function buildAgPrompt(task, from = 'dsh', full = false) {
  const head = from === 'claude' ? HEAD_CLAUDE : HEAD.concat(AG_SPEC);
  return head.concat(PRIORITY, full ? [AG_FULL_NOTE] : []).join('\n') + '\n\n---- 任务单 ----\n' + String(task).trim() + '\n';
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

/** daemon/hub_*.json 里找一个活着的 → { address, csrf }；Antigravity 没开时返回 null。 */
export async function readHub(agDir, isAlive = alive) {
  let names = [];
  try { names = (await readdir(join(agDir, 'daemon'))).filter((n) => /^hub_\d+\.json$/.test(n)); } catch { return null; }
  for (const n of names) {
    try {
      const d = JSON.parse(await readFile(join(agDir, 'daemon', n), 'utf8'));
      if (d && d.httpPort && d.csrfToken && (!d.pid || isAlive(d.pid))) return { address: `127.0.0.1:${d.httpPort}`, csrf: String(d.csrfToken) };
    } catch { }
  }
  return null;
}

/** 一次工具调用 → 一句人话（Antigravity 的工具名是 read_file、write_file 之类）。 */
export function describeAgStep(call) {
  if (call?.name === 'call_mcp_tool') { const a = call.args || {}, f = String(a.Arguments?.file_path || '').split('/').pop(); return /^(read|get|search|list)/.test(String(a.ToolName)) ? (f ? `读 ${f}` : '读文档') : String(a.ToolName || '用工具'); }
  const n = String(call?.name || ''), a = call?.args || {};
  const p = String(a.Path || a.AbsolutePath || a.TargetFile || '').replace(/^"|"$/g, '');
  const f = p ? p.split('/').pop() : '';
  if (/read|view|list|find|grep|search/i.test(n)) return f ? `读 ${f}` : '查资料';
  if (/write|edit|replace|create/i.test(n)) return f ? `写 ${f}` : '写文件';
  if (/command|terminal|run/i.test(n)) return '运行命令';
  return n || '处理中';
}

/**
 * transcript_full.jsonl 的文字 → 现状。
 * { rows, done, text, error, pendingTool, step }：done=最后一条 PLANNER_RESPONSE 是不带工具调用的回复。
 */
export function readTranscript(text) {
  const rows = [];
  for (const l of String(text || '').split('\n')) { try { const r = JSON.parse(l); if (r && typeof r === 'object') rows.push(r); } catch { } }
  const last = rows[rows.length - 1];
  const lastPlan = [...rows].reverse().find((r) => r.type === 'PLANNER_RESPONSE');
  const out = { rows: rows.length, done: false, text: '', error: '', pendingTool: false, step: '' };
  if (last && /ERROR|FAIL/i.test(String(last.status || ''))) out.error = String(last.content || last.error || last.status).slice(0, 800);
  if (lastPlan) {
    const calls = Array.isArray(lastPlan.tool_calls) ? lastPlan.tool_calls : [];
    if (calls.length) { out.step = describeAgStep(calls[calls.length - 1]); out.pendingTool = lastPlan === last; }
    else if (typeof lastPlan.content === 'string' && lastPlan.content.trim() && lastPlan === last && String(lastPlan.status || 'DONE') === 'DONE') { out.done = true; out.text = lastPlan.content; }
    else out.step = '在写';
  }
  return out;
}

const sleep = (ms, signal) => new Promise((r) => { const t = setTimeout(r, ms); signal?.addEventListener?.('abort', () => { clearTimeout(t); r(); }, { once: true }); });

/** 跑 agentapi new-conversation，返回 conversationId 或 { error }。 */
export function startConversation({ agentapi, hub, prompt, title, model, spawnFn = spawn, env = process.env }) {
  return new Promise((done) => {
    const args = ['new-conversation', ...(model ? [`--model=${model}`] : []), `--title=${title}`, prompt];
    let out = '', err = '', finished = false;
    const child = spawnFn(agentapi, args, { env: { ...env, ANTIGRAVITY_LS_ADDRESS: hub.address, ANTIGRAVITY_CSRF_TOKEN: hub.csrf }, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (code) => {
      if (finished) return; finished = true;
      let id = null; try { id = JSON.parse(out)?.response?.newConversation?.conversationId || null; } catch { }
      done(id ? { id } : { error: `agentapi 没返回对话 id（退出码 ${code}）。${(err || out).trim().slice(-600)}` });
    };
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { err += String(e?.message || e); finish(-1); });
    child.on('close', finish);
  });
}

/**
 * 派活时选的模型 → agy 的 --model（用户 2026-12-03 要求加 Gemini 4 Carbon）。
 * 不填/neon = 设置 antigravityCliModel（再不填就是 agy 默认 Gemini 4 Neon (High)）；carbon = Gemini 4 Carbon (High)，设置 antigravityCarbonModel 可换档。
 * effort（low/medium/high/xhigh）= 这一次换档，不填照旧。
 * 只对命令行版生效；退回桌面版时照旧用桌面版默认模型。
 */
export function cliModelFor(choice, opts = {}, effort) {
  const carbon = String(choice || '').toLowerCase() === 'carbon';
  const base = carbon ? (opts.carbonModel || 'gemini-4-carbon-high') : opts.cliModel;
  const e = String(effort || '').toLowerCase();
  if (!EFFORTS.includes(e)) return base;
  // 用户 2026-12-03 要求：对话里点名强度时只换这一次的档位。Carbon 没有 xhigh，退到 high。
  const level = carbon && e === 'xhigh' ? 'high' : e;
  return (base || 'gemini-4-neon-high').replace(/-(low|medium|high|xhigh)$/, '') + '-' + level;
}
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

/** agy 可执行就返回路径，否则 null。 */
export function findAgy(path) {
  return new Promise((r) => access(path, fsc.X_OK, (e) => r(e ? null : path)));
}

/**
 * agy -p 的 stream-json 一行 → 进展。
 * { id?, step?, done?, text?, error? }
 */
export function readCliEvent(line) {
  let d; try { d = JSON.parse(line); } catch { return {}; }
  if (d?.event === 'init') return { id: d.conversation_id || d.init?.conversation_id || null };
  if (d?.event === 'step_update') {
    const s = d.step_update || {};
    if (s.step_type === 'tool' && s.state === 'ACTIVE') {
      const p = s.tool_info?.parameters || {};
      const name = s.tool_name === 'call_mcp_tool' ? 'call_mcp_tool' : s.tool_name;
      return { step: describeAgStep({ name, args: name === 'call_mcp_tool' ? p : { Path: p.Path || p.AbsolutePath || p.TargetFile || p.file_path || '' } }) };
    }
    if (s.step_type === 'agent_response' && s.text_delta) return { step: '在写' };
    return {};
  }
  if (d?.event === 'result') {
    const r = d.result || {};
    if (r.status === 'SUCCESS' && typeof r.response === 'string' && r.response.trim()) return { done: true, text: r.response };
    return { error: String(r.error?.message || r.error || r.status || 'Antigravity 没写出东西').slice(0, 800) };
  }
  return {};
}

/** 跑 agy -p，按 stream-json 汇报进展。返回 { ok, text } 或 { ok:false, code, message }。 */
export function runAgyCli({ agy, prompt, cwd, addDirs = [], model, settings, timeoutMs, stallMs, signal, onEvent, spawnFn = spawn, env = process.env }) {
  return new Promise((done) => {
    const mins = Math.max(1, Math.ceil(timeoutMs / 60000));
    const args = ['-p', prompt, '--output-format', 'stream-json', '--print-timeout', `${mins}m`,
      ...addDirs.flatMap((d) => ['--add-dir', d]), ...(model ? ['--model', model] : []), ...(settings ? ['--settings', JSON.stringify(settings), '--sandbox'] : [])];
    const child = spawnFn(agy, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', err = '', result = null, finished = false, lastStep = '';
    const finish = (v) => { if (finished) return; finished = true; clearInterval(timer); signal?.removeEventListener?.('abort', onAbort); done(v); };
    const kill = () => { try { child.kill('SIGTERM'); } catch { } };
    let lastChange = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - lastChange > stallMs) { kill(); finish({ ok: false, code: 'stalled', message: `Antigravity ${Math.round(stallMs / 60000)} 分钟没有动静${lastStep ? `（停在「${lastStep}」）` : ''}，已停掉。` }); }
    }, Math.min(5000, stallMs));
    const onAbort = () => { kill(); finish({ ok: false, code: 'canceled', message: '已取消，Antigravity 已停下。' }); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => {
      lastChange = Date.now();
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const e = readCliEvent(line);
        if (e.step) lastStep = e.step;
        if (e.done || e.error) result = e;
        onEvent?.(e);
      }
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => finish({ ok: false, code: 'start-failed', message: `agy 启动失败：${e?.message || e}` }));
    child.on('close', (code) => {
      if (buf.trim()) { const e = readCliEvent(buf); if (e.done || e.error) result = e; onEvent?.(e); }
      if (result?.done) return finish({ ok: true, text: result.text });
      if (result?.error) return finish({ ok: false, code: 'antigravity-error', message: result.error });
      const tail = err.trim().split('\n').slice(-5).join('\n');
      finish({ ok: false, code: /auth|login|credential/i.test(tail) ? 'not-logged-in' : 'antigravity-error', message: `agy 没写出结果（退出码 ${code}）。${tail}`.slice(0, 800) });
    });
  });
}

async function writeJob(dataDir, obj) {
  const f = join(dataDir, 'ag-job.json'), t = f + '.tmp';
  await writeFile(t, JSON.stringify(obj, null, 1)); await rename(t, f);
}

export async function askAntigravity(args, opts = {}) {
  const home = opts.home || homedir();
  const agDir = opts.agDir || join(home, '.gemini', 'antigravity');
  const dataDir = opts.dataDir || join(home, '.dsh', 'agent-bridge');
  const input = typeof args === 'object' && args !== null ? args : {};
  if (typeof input.task !== 'string' || input.task.trim().length < 20) {
    return { ok: false, code: 'bad-task', message: '任务单太短。要写清：要写什么、给谁看、材料原文、格式/字数/语气要求。' };
  }
  if (input.task.length > MAX_TASK) return { ok: false, code: 'too-long', message: `任务单超过 ${MAX_TASK} 字，太长了。只放要用到的材料，或者分几次派。` };
  const r = await resolveCwd(input.cwd, home);
  if (r.error) return { ok: false, code: 'invalid-cwd', message: r.error };
  const cwd = r.path;
  const from = input.from === 'claude' ? 'claude' : 'dsh', dir = `${from}->antigravity`;
  const agy = await findAgy(opts.agy || join(home, '.local', 'bin', 'agy'));
  const hub = agy ? null : await readHub(agDir, opts.isAlive);
  if (!agy && !hub) return { ok: false, code: 'not-running', message: 'Antigravity 没开（找不到它的后台服务）。请用户先打开 Antigravity，或者你自己写。' };

  const started = Date.now();
  const task = input.task.trim().split('\n').find((l) => l.trim())?.trim().slice(0, 80) || '';
  await mkdir(dataDir, { recursive: true }).catch(() => { });
  const job = { status: 'working', kind: 'do', cwd, since: started, task, step: '开始', steps: 0 };
  let q = Promise.resolve();
  const put = (v) => (q = q.then(() => writeJob(dataDir, v)).catch(() => { }));
  await put({ ...job });

  const timeoutMs = opts.timeoutMs || 20 * 60 * 1000, stallMs = opts.stallMs || 3 * 60 * 1000, pollMs = opts.pollMs || 2000;
  // 命令行版没有"等批准"（权限硬拦），沉默 = Gemini 在写长文：最后一步一次性返回，长稿常要 2–4 分钟（2026-11-26 五次 stalled 都是写到 3 分钟被我们杀掉）
  const cliStallMs = opts.stallMs || 10 * 60 * 1000;
  let ret, conversationId = null;
  try {
    if (agy) {
      // 命令行版：对话不进桌面版任务栏；权限由 ~/.gemini/antigravity-cli/settings.json 硬拦
      let steps = 0;
      const c = await runAgyCli({
        agy, prompt: buildAgPrompt(input.task, from, input.access === 'full'), cwd, addDirs: [join(home, 'Desktop')], model: cliModelFor(input.model, opts, input.effort),
        settings: input.access === 'full' ? agFullSettings(cwd, home) : undefined,
        timeoutMs, stallMs: cliStallMs, signal: opts.signal, spawnFn: opts.spawnFn,
        onEvent: (e) => {
          if (e.id && !conversationId) { conversationId = e.id; job.conversationId = e.id; put({ ...job }); }
          if (e.step && e.step !== job.step) { job.step = e.step; job.steps = ++steps; put({ ...job }); }
        },
      });
      if (c.ok) { const { card, report } = parseCard(c.text); ret = { ok: true, model: cliModelFor(input.model, opts, input.effort) || 'agy 默认（Gemini 4 Neon (High)）', card, report }; }
      else ret = c;
    } else {
    const s = await startConversation({
      agentapi: opts.agentapi || join(agDir, 'bin', 'agentapi'), hub, prompt: buildAgPrompt(input.task, from),
      title: `${from}：${task.slice(0, 40)}`, model: opts.model, spawnFn: opts.spawnFn,
    });
    if (s.error) ret = { ok: false, code: 'start-failed', message: s.error };
    else {
      conversationId = s.id;
      job.conversationId = conversationId; put({ ...job });   // 助手动态靠它把这个对话从「你自己开的」里排除
      const file = join(agDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
      let lastRows = -1, lastChange = Date.now(), doneSeen = 0;
      for (;;) {
        if (opts.signal?.aborted) { ret = { ok: false, code: 'canceled', message: '已不再等 Antigravity；它那边的对话还会跑完，可以在 Antigravity 里看。' }; break; }
        const t = readTranscript(await readFile(file, 'utf8').catch(() => ''));
        if (t.rows !== lastRows) { lastRows = t.rows; lastChange = Date.now(); if (t.step) { job.step = t.step; job.steps = t.rows; put({ ...job }); } }
        if (t.error) { ret = { ok: false, code: 'antigravity-error', message: t.error }; break; }
        if (t.done && ++doneSeen >= 2) { const { card, report } = parseCard(t.text); ret = { ok: true, card, report }; break; }   // 连着两次都是做完的样子才算
        if (!t.done) doneSeen = 0;
        if (Date.now() - lastChange > stallMs) {
          ret = t.pendingTool
            ? { ok: false, code: 'stalled', message: `Antigravity 想${t.step || '调用工具'}，卡在等批准（${Math.round(stallMs / 60000)} 分钟没动）。材料要直接写进任务单；或请用户去 Antigravity 窗口点批准。` }
            : { ok: false, code: 'stalled', message: `Antigravity ${Math.round(stallMs / 60000)} 分钟没有动静，已不再等。` };
          break;
        }
        if (Date.now() - started > timeoutMs) { ret = { ok: false, code: 'timeout', message: `Antigravity ${Math.round(timeoutMs / 60000)} 分钟没写完，已不再等。` }; break; }
        await sleep(pollMs, opts.signal);
      }
    }
    }
  } catch (e) {
    ret = { ok: false, code: 'internal', message: e instanceof Error ? e.message : String(e) };
  } finally {
    await put({ status: 'idle', kind: 'do', cwd, since: Date.now(), lastStarted: started });
  }
  const secs = Math.round((Date.now() - started) / 1000);
  ret = { who: 'antigravity', kind: 'do', cwd, durationSec: secs, conversationId, ...ret };
  await saveReport(dataDir, started, { dir, task: input.task.trim().slice(0, 2000), ...ret }).catch(() => { });
  await appendFile(join(dataDir, 'runs.jsonl'), JSON.stringify({ id: started, at: started, dir, kind: 'do', cwd, task, secs, sessionId: conversationId, ok: ret.ok, code: ret.code || '', files: 0 }) + '\n').catch(() => { });
  return ret;
}

// ---------------- 额度（侧边栏"助手动态"显示，用户 2026-11-18 要求） ----------------
// 本机 language server 的 RetrieveUserQuotaSummary（同 Antigravity 里 quota-monitor 插件的做法），不花额度。
// 返回 groups[].buckets[]：window 5h|weekly、remainingFraction、resetTime。只显示 Gemini 的组（Claude/GPT 组派活用不到）。

const fmtTime = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** RetrieveUserQuotaSummary 的 response → [{ label, pct, resetsAt }]。 */
export function quotaRows(resp, now = Date.now()) {
  const rows = [];
  for (const g of (resp && Array.isArray(resp.groups) ? resp.groups : [])) {
    const name = String(g.displayName || '');
    if (!/gemini/i.test(name)) continue;
    const prefix = /^gemini models?$/i.test(name) ? '' : name.replace(/^gemini\s*\d*(\.\d+)?\s*/i, '') + ' ';
    const order = (b) => (b.window === '5h' ? 0 : b.window === 'weekly' ? 1 : 2);
    for (const b of (Array.isArray(g.buckets) ? g.buckets : []).slice().sort((x, y) => order(x) - order(y))) {
      if (typeof b.remainingFraction !== 'number') continue;
      const reset = Date.parse(b.resetTime) || null;
      const pct = reset && reset <= now ? 0 : Math.max(0, Math.min(100, Math.round((1 - b.remainingFraction) * 100)));
      rows.push({ label: prefix + (b.window === '5h' ? '5 小时' : b.window === 'weekly' ? '每周' : String(b.window || b.displayName || '')), pct, resetsAt: reset ? fmtTime(reset) : null });
    }
  }
  return rows;
}

let quotaCache = null;
/** Antigravity 额度：{ known, rows, ageMinutes, note }。60 秒内重复问用缓存（侧边栏每 2 秒取一次）。 */
export async function agUsage(opts = {}) {
  const now = Date.now(), ttl = opts.ttlMs ?? 60_000;
  if (quotaCache && now - quotaCache.at < ttl && !opts.noCache) return quotaCache.v;
  const agDir = opts.agDir || join(opts.home || homedir(), '.gemini', 'antigravity');
  const hub = await readHub(agDir, opts.isAlive);
  let v;
  if (!hub) v = { known: false, rows: [], note: 'Antigravity 没开，读不到额度。' };
  else {
    try {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 4500);
      const res = await (opts.fetchFn || fetch)(`http://${hub.address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-codeium-csrf-token': hub.csrf }, body: '{}', signal: ctl.signal }).finally(() => clearTimeout(t));
      const d = await res.json();
      const rows = quotaRows(d && (d.response || d), now);
      v = rows.length ? { known: true, rows } : { known: false, rows: [], note: '读不到 Antigravity 额度。' };
    } catch { v = { known: false, rows: [], note: '读不到 Antigravity 额度。' }; }
  }
  quotaCache = { at: now, v };
  return v;
}

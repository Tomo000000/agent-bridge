#!/usr/bin/env node
// Claude Code 额度不够时把活派给 Antigravity（Gemini，命令行版 agy，只读：不写文件、不跑命令）。
// 用法：node ~/tools/agent-bridge/bin/ask-antigravity.mjs <项目文件夹绝对路径> [carbon] < 任务单.txt
// 第二个参数写 carbon 就用 Gemini 4 Carbon (High)，不写用默认的 Gemini 4 Neon。
// 输出 JSON：{ ok, report, durationSec, conversationId } 或 { ok:false, code, message }
import { askAntigravity } from '../lib/antigravity.js';

const cwd = process.argv[2];
const model = process.argv[3];
let task = '';
for await (const c of process.stdin) task += c;
const r = await askAntigravity({ cwd, task, model, from: 'claude' });
delete r.card;
process.stdout.write(JSON.stringify(r, null, 1) + '\n');
process.exit(r.ok ? 0 : 1);

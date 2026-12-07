#!/usr/bin/env node
// 用法：node ~/tools/agent-bridge/bin/ask-dsh.mjs <项目文件夹绝对路径> < 任务单.txt
// 输出一行 JSON：{ ok, report, filesChanged, sandboxDenials, durationSec, sessionId } 或 { ok:false, code, message }
import { askDsh } from '../lib/ask-dsh.js';

const cwd = process.argv[2];
let task = '';
for await (const c of process.stdin) task += c;
const r = await askDsh({ cwd, task });
process.stdout.write(JSON.stringify(r, null, 1) + '\n');
process.exit(r.ok ? 0 : 1);

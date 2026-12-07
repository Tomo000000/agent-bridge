#!/usr/bin/env node
// 假 dsh：按 FAKE_DSH 模式吐 --json 事件。
let input = '';
for await (const c of process.stdin) input += c;
const out = (e) => process.stdout.write(JSON.stringify(e) + '\n');
const mode = process.env.FAKE_DSH || 'ok';
out({ type: 'session', sessionId: 'session-x', cwd: process.cwd() });
if (mode === 'nokey') {
  out({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'no API key sk-leak123' } } });
  out({ type: 'final', text: '' });
  process.exit(1);
}
out({ type: 'tool_call', callId: 'a', tool: 'write', input: { file_path: process.cwd() + '/out.md', content: 'x' } });
out({ type: 'tool_result', callId: 'a', status: 'completed', result: 'ok' });
out({ type: 'tool_call', callId: 'b', tool: 'write', input: { file_path: '/elsewhere/x', content: 'x' } });
out({ type: 'tool_result', callId: 'b', status: 'error', result: 'Error: [sandbox: file access denied under workspace-write mode]' });
out({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } });
out({ type: 'final', text: `HAS_TASK=${input.includes('---- 任务单 ----')} KEY=${process.env.DEEPSEEK_API_KEY === 'sk-test' }` });

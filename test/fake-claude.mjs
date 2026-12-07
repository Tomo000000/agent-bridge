#!/usr/bin/env node
// 假 claude：读 stdin 的 prompt，按 FAKE_MODE 吐 stream-json
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const mode = process.env.FAKE_MODE || 'ok';
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  if (mode === 'hang') { setInterval(() => {}, 1000); return; }
  out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  const args = process.argv.slice(2), tmp = args[args.indexOf('--add-dir') + 1];
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: process.cwd() + '/a.txt' } }, { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: '/tmp/x.py' } }, { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/x' } }] }, session_id: 'sess-1' });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }, { type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'denied' }] } });
  require_tmp: if (!input.includes(tmp) || !args.includes('mcp__docx__read_document')) { out({ type: 'result', is_error: true, result: 'no tmp/mcp' }); process.exit(0); }
  out({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 4102444800 }, seven_day: { utilization: 0.1, resetsAt: 4102444800 } } } });
  if (mode === 'crash') process.exit(3);
  if (mode === 'fable') {
    const m = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'none';
    out({ type: 'result', subtype: 'success', is_error: false, result: `MODEL=${m} KEY=${process.env.ANTHROPIC_API_KEY || 'none'}`, session_id: 'sess-1', total_cost_usd: 0.2345 });
    process.exit(0);
  }
  if (mode === 'card') {
    const card = { verdict: '改后能交', summary: '改了 1 处，有 1 件要你定', changes: [{ where: '第5.2条', from: '30日', to: '三十（30）日', why: '统一写法' }], decisions: [{ question: '违约金上限写进主合同吗？', options: ['写进', '不写'] }] };
    out({ type: 'result', subtype: 'success', is_error: false, result: 'HAS_SPEC=' + input.includes('```card') + '\n正文\n```card\n' + JSON.stringify(card) + '\n```', session_id: 'sess-1' });
    process.exit(0);
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'PROMPT_HAS_TASK=' + input.includes('任务单'), session_id: 'sess-1', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'ls /' } }] });
});

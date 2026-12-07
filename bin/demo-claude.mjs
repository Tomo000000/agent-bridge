#!/usr/bin/env node
// 演示用假 claude（不花额度）：慢慢走几步，最后交一张卡片。用法见 AGENTS.md「卡片」一节。
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  out({ type: 'system', subtype: 'init', session_id: 'demo' });
  const steps = [['Read', { file_path: '/演示/采购合同_v3.docx' }], ['mcp__docx__read_comments', { file_path: '/演示/采购合同_v3.docx' }], ['Grep', {}], ['Bash', { description: '核对条款编号' }], ['Edit', { file_path: '/演示/采购合同_v3.docx' }]];
  for (const [i, [name, inp]] of steps.entries()) { out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' + i, name, input: inp }] } }); await wait(3000); }
  const card = { verdict: '改后能交', summary: '【演示】改了 3 处写法，有 1 件要你定',
    changes: [{ where: '第5.2条', from: '30日', to: '三十（30）日', why: '全文期限写法统一' }, { where: '第8条', from: '甲方', to: '买方', why: '和定义条款一致' }, { where: '附件', from: '附件一', to: '附件1', why: '和正文引用一致' }],
    decisions: [{ question: '违约金上限要不要写进主合同？', options: ['写进主合同', '留在附件'] }] };
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 'demo',
    result: '【这是演示，没有真的派给 Claude，也没有改任何文件。】\n\n复核结论：改后能交。\n\n1. 第5.2条 "30日" 改成 "三十（30）日"，全文期限写法统一。\n2. 第8条 "甲方" 改成 "买方"，和定义条款一致。\n3. "附件一" 改成 "附件1"。\n\n要你定：违约金上限要不要写进主合同。\n\n```card\n' + JSON.stringify(card) + '\n```' });
});

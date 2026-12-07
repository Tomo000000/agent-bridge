/**
 * 卡片：Claude 汇报末尾的 ```card JSON 块 → dsh 对话里的卡片（lib/client.js 画）。
 * 也负责把后台 claude 的每一步工具调用翻成一句人话，写进 state.json，卡片进行中时显示。
 * 2026-11-17 用户要求：Claude 的输出直接在 dsh 里可视化，dsh 只说一句，不转述。
 */
import { basename } from 'node:path';

export const VERDICTS = {
  能交: 'ok', 完成: 'ok',
  改后能交: 'warn', 部分完成: 'warn',
  不能交: 'bad', 没做: 'bad', 没做完: 'bad',
};

export const CARD_SPEC = [
  '汇报正文写完后，最后附一个 ```card 代码块，里面是一个 JSON，dsh 界面会把它画成卡片给用户看（正文照常写，卡片是正文的浓缩）：',
  '{"verdict":"能交|改后能交|不能交（复核用）或 完成|部分完成|没做（派活用）","summary":"一句话结论，30 字以内",',
  '"changes":[{"where":"位置，如 第5.2条 / 文件名:行号","from":"原来的文字","to":"现在的文字","why":"为什么改，15 字以内"}],',
  '"decisions":[{"question":"要用户定的事","options":["选项一","选项二"]}]}',
  'changes 最多 12 条，from/to 只写变了的词句，不写整段；新增内容 from 留空，删除 to 留空。没有就给空数组。代码块之后不要再写字。',
].join('\n');

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** 从汇报里取出最后一个 ```card 块。返回 { card, report }：card 不合格时为 null，report 去掉了这个块。 */
export function parseCard(text) {
  const s = String(text ?? '');
  const re = /```card\s*\n([\s\S]*?)\n?```/g;
  let m, last = null;
  while ((m = re.exec(s))) last = m;
  if (!last) return { card: null, report: s.trim() };
  const report = (s.slice(0, last.index) + s.slice(last.index + last[0].length)).trim();
  let raw;
  try { raw = JSON.parse(last[1]); } catch { return { card: null, report }; }
  if (!raw || typeof raw !== 'object') return { card: null, report };
  const verdict = str(raw.verdict, 12);
  const card = {
    verdict, tone: VERDICTS[verdict] || 'info',
    summary: str(raw.summary, 120),
    changes: (Array.isArray(raw.changes) ? raw.changes : []).slice(0, 20)
      .filter((c) => c && typeof c === 'object')
      .map((c) => ({ where: str(c.where, 60), from: str(c.from, 300), to: str(c.to, 300), why: str(c.why, 80) }))
      .filter((c) => c.from || c.to),
    decisions: (Array.isArray(raw.decisions) ? raw.decisions : []).slice(0, 6)
      .filter((d) => d && typeof d === 'object' && str(d.question, 200))
      .map((d) => ({ question: str(d.question, 200), options: (Array.isArray(d.options) ? d.options : []).map((o) => str(o, 40)).filter(Boolean).slice(0, 4) })),
  };
  if (!card.verdict && !card.summary && !card.changes.length && !card.decisions.length) return { card: null, report };
  return { card, report };
}

/** 一次工具调用 → 一句人话，比如"读 采购合同.docx"。 */
export function describeStep(name, input = {}) {
  const f = input.file_path || input.notebook_path || input.path;
  const file = typeof f === 'string' && f ? basename(f) : '';
  if (name === 'Read' || /^mcp__docx__(read|get|search|list)/.test(name)) return file ? `读 ${file}` : '读文件';
  if (name === 'Edit' || name === 'MultiEdit' || name === 'Write' || name === 'NotebookEdit') return file ? `改 ${file}` : '改文件';
  if (name === 'Bash') return typeof input.description === 'string' && input.description ? input.description.slice(0, 40) : '运行命令';
  if (name === 'Grep' || name === 'Glob') return '搜索文件';
  if (name === 'Skill') return `用技能 ${input.skill || ''}`.trim();
  if (name === 'TodoWrite') return '列计划';
  return name.replace(/^mcp__[^_]+__/, '');
}

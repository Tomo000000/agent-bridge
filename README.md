# agent-bridge

**One chat window, three agents: DeepSeek does the bulk work, Claude Code does the hard parts and reviews, Gemini writes prose. Each can hand work to the others.**

English · [中文](#中文)

This is a plugin for the DeepSeek Harness desktop app (`dsh`) plus a few CLI scripts for Claude Code. I built it for my own legal and writing work: DeepSeek is cheap and never runs out of quota, Claude is better at judgment and Word redlines but has quota limits, and Gemini is good at long-form text. Instead of copy-pasting between three apps, I say the task once in dsh and it routes the work.

> This is a personal setup published as-is. It assumes macOS, dsh, Claude Code and (optionally) the Antigravity `agy` CLI, and paths like `~/.dsh/` and `~/.claude/`. Expect to read the code and adapt it.

## What it does

**Delegation tools inside dsh**

- `ask_claude` — runs `claude -p` in the background in the project folder, either to *do* a task or to *review* dsh's work. Sandboxed: writes only inside the project folder, no network, Office files readable through a read-only docx MCP. `access: "full"` opens Bash/web for one call when you explicitly ask.
- `ask_antigravity` — sends writing tasks to Gemini through the `agy` CLI with read-only permissions; dsh saves the result.
- `claude_usage` — shows Claude's 5-hour and weekly quota. At ≥ 90% `ask_claude` refuses and dsh finishes the job itself, marked "not reviewed by Claude".

**Results as cards, not paraphrase**

The delegated agent ends its report with a small JSON card (verdict, changes, open questions). The plugin renders it as a card in the dsh conversation, so dsh says one line instead of re-summarising. Open questions become buttons; clicking several builds a multi-line reply draft. A right sidebar shows live progress of every delegated job.

**Guards learned from real mistakes**

- **Review guard** — before each turn, lists Office files in the project changed *after* their last Claude review, so "it was reviewed earlier" can't slip through.
- **File guard** — snapshots your Office files around every tool call. If the agent overwrites or deletes a version you saved yourself, the plugin restores yours, moves the agent's output to `…-dsh新版-HHMMSS`, and tells the agent. While a file is open in Word/PowerPoint (`~$` lock file present), nobody may replace it.
- **Wait for the user** — if the reviewer asked you a question, dsh can't dispatch the next agent until you answer.

**The other direction (Claude Code → others)**

- `bin/ask-dsh.mjs` — Claude Code hands bulk work (batch extraction, translation drafts) to headless dsh.
- `bin/ask-antigravity.mjs` — Claude Code hands writing to Gemini.
- `bin/quota-hint.mjs` — a `UserPromptSubmit` hook that tells Claude when its quota is ≥ 80%, so it starts delegating on its own.

## Install

1. Clone somewhere, e.g. `~/tools/agent-bridge`, and run `npm test` (Node ≥ 22).
2. In your dsh profile's `package.json`, add `"dsh-agent-bridge": "link:/path/to/agent-bridge"`, add it to `dsh.profile.bundles`, then install with dsh's bundled pnpm (`install --offline`). Quit dsh fully (⌘Q) and reopen.
3. Optional settings (in your profile's `cordis.patch.yml` under `id: agent-bridge`): `claudePath`, `reviewReminder`, `fileGuard`, `antigravityCliModel`.

`bin/demo-claude.mjs` is a fake Claude for trying the cards without spending quota.

## Privacy

Whatever you delegate is sent to the provider of the agent that receives it (DeepSeek, Anthropic or Google). Logs and reports stay in `~/.dsh/agent-bridge/`.

## License

MIT

---

## 中文

**一个对话窗口，三个助手：DeepSeek 做量大的活，Claude Code 做难的和复核，Gemini 写成段的文字，互相派活。**

这是 DeepSeek Harness 桌面版（dsh）的插件，外加几个给 Claude Code 用的脚本。我做法律和写作的活：DeepSeek 便宜、额度用不完；Claude 判断力和 Word 修订更好，但有额度；Gemini 写长文顺。所以只在 dsh 里说一遍任务，由它分配。

- **派活**：`ask_claude`（后台 `claude -p`，只能写项目文件夹、不联网，派活或复核）、`ask_antigravity`（经 `agy` 命令行交给 Gemini 写文本，只读）、`claude_usage`（看额度，≥90% 不派，dsh 自己做完并标明未经复核）。
- **结果画成卡片**：被派的助手在汇报末尾附一张 JSON 卡片，插件在 dsh 对话里画出来，待定的问题变成按钮；右侧边栏看所有派出去的活的进度。
- **踩坑后加的保护**：复核提醒（复核后又改过的 Office 文件会列出来）、文件保护（助手盖掉你自己存的版本时自动还原，文件在 Word/PPT 里开着时谁都不许换）、等你回答（复核者问了问题，你没答之前不派下一个）。
- **反方向**：Claude Code 可以用 `bin/ask-dsh.mjs`、`bin/ask-antigravity.mjs` 把活派给 dsh 或 Gemini；`bin/quota-hint.mjs` 钩子在额度 ≥80% 时提醒 Claude 自己派出去。

这是我自己的配置原样公开，依赖 macOS、dsh、Claude Code 和本机路径，拿去用要读代码自己改。派出去的内容会发给对应的模型服务商。

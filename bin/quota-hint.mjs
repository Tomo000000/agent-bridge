#!/usr/bin/env node
// Claude Code 的 UserPromptSubmit hook（用户 2026-11-23 要求：额度不够时 Claude 自己把活派给 Gemini）。
// 5 小时或每周额度 ≥ HINT_PCT 时往上下文塞一句提醒，否则什么都不输出。出任何错都静默退出，不挡用户发消息。
import { readUsage } from '../lib/index.js';

const HINT_PCT = 80;
try {
  const u = await readUsage();
  const now = Date.now();
  const live = (w) => (!w ? null : w.resetsAt && w.resetsAt <= now ? 0 : w.pct);
  const five = live(u?.fiveHour), week = live(u?.sevenDay);
  const over = [five >= HINT_PCT && `5 小时 ${five}%`, week >= HINT_PCT && `每周 ${week}%`].filter(Boolean);
  if (over.length) {
    const age = Math.round((now - (u.fetchedAtMs || 0)) / 60000);
    process.stdout.write(`[额度提醒] Claude 额度 ${over.join('、')}（${age} 分钟前的数据）。按 ask-antigravity 技能：这条消息里能派给 Gemini 的活先派出去，Claude 只写任务单、复核和存文件。\n`);
  }
} catch { }
process.exit(0);

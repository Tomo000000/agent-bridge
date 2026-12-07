/**
 * 等用户回答（2026-12-01 用户要求）：Claude（或 Antigravity）的卡片里有要用户定的事（card.decisions）时，
 * 同一会话里用户回话之前，不许 dsh 接着派 ask_claude / ask_antigravity。
 * 起因：dsh 派 Claude 复核，Claude 问了用户问题，用户还没答，dsh 同一轮就把稿子交给 Gemini 了，白跑一轮。
 *
 * 会话 id 在工具 execute 里不一定拿得到，所以由 tools/execute 钩子用 AsyncLocalStorage 传进来（文件保护那个钩子实测拿得到）。
 * 拿不到会话 id 时退回按项目文件夹记。真人消息（session/event 的 user/message、source.kind=user）一到就解除；
 * 漏了事件也只拦 3 小时。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export const callScope = new AsyncLocalStorage();
export const WAIT_TTL_MS = 3 * 60 * 60 * 1000;
const NAMES = { claude: 'Claude', antigravity: 'Antigravity' };

const normCwd = (p) => {
  if (typeof p !== 'string' || !p.trim()) return '';
  const s = p.trim();
  return 'cwd:' + resolve(s === '~' ? homedir() : s.startsWith('~/') ? homedir() + s.slice(1) : s);
};

/** 这次调用对应的记录键：有会话 id 用会话 id，没有用项目文件夹。 */
export function keyOf(sid, cwd) { return sid ? 'sid:' + sid : normCwd(cwd); }

export function createWaitGate({ now = () => Date.now(), ttlMs = WAIT_TTL_MS } = {}) {
  const pending = new Map();   // key → { who, questions, at }
  return {
    pending,
    /** 结果里有要用户定的事就记下，返回问题列表（没有返回空数组）。 */
    note(key, who, card) {
      const questions = (Array.isArray(card?.decisions) ? card.decisions : []).map((d) => d?.question).filter(Boolean);
      if (key && questions.length) pending.set(key, { who, questions, at: now() });
      return questions;
    },
    /** 还在等用户回答的那一条（过期的顺手删掉）。 */
    check(key) {
      const p = key && pending.get(key);
      if (!p) return null;
      if (now() - p.at > ttlMs) { pending.delete(key); return null; }
      return p;
    },
    /** 用户在会话 sid 里回话了：按会话 id 和该会话的项目文件夹都解除。 */
    userReplied(sid, cwd) {
      if (sid) pending.delete('sid:' + sid);
      const c = normCwd(cwd); if (c) pending.delete(c);
    },
  };
}

/** 被拦时交回给 dsh 的结果。 */
export function blockedResult(p) {
  const who = NAMES[p.who] || 'Claude';
  return {
    ok: false, code: 'waiting-user', waitForUser: true, questions: p.questions,
    message: `${who} 刚才有 ${p.questions.length} 件事要用户定，用户还没回答，这次没派。现在结束这一轮：只回一句"${who} 有 ${p.questions.length} 件事要你定，见上面卡片，你定了我再接着做"，不要再调用任何派活工具，也不要替用户做决定。用户回话后再派。`,
  };
}

/** 有待定问题时附在正常结果上的提醒。 */
export function waitNotice(who, questions) {
  const n = NAMES[who] || 'Claude';
  return `${n} 有 ${questions.length} 件事要用户定（见卡片）。先停下：这一轮只回一句话，等用户回答后再继续，不要接着派 Claude 或 Antigravity，也不要自己替用户选。`;
}

/** 判断一条会话事件是不是用户本人发的消息。 */
export function isUserMessage(event) {
  return !!event && event.type === 'user/message' && event.data?.source?.kind === 'user';
}

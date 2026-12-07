/**
 * dsh-agent-bridge 浏览器半（手写，不经构建；加载契约同 dsh-attention-health/lib/client.js）。
 *
 * 把 ask_claude / ask_antigravity 的工具调用在 dsh 对话里画成 Claude / Antigravity 的卡片（2026-11-17 用户要求：
 * 助手的输出直接可视化，dsh 只说一句，不转述）。同一套卡片，data-who 换名字和主色。
 * 用户的 dsh 是紧凑模式（transcriptView: compact）：工具调用全折进"已完成，用时 N 秒"里。
 * 所以卡片不挂在工具行上，而是自己注册一个对话节点（ctx.uiConversation.events.register，
 * groupTree:'turn' = 整轮级别，不进折叠），渲染器挂 conversation.chat.node（key = 节点 kind）。
 * 折叠里的工具行（tool.call.toolview，key = ask_claude）只留一行小字，免得展开后两张卡。
 * 结果块形状同 dsh 内置 rootResult：content[{type:'text',text}]、isError；参数在 tool/call 的 data.arguments。
 * 进行中每 2 秒取 /agent-bridge/progress（host 半读 ~/.dsh/agent-bridge/state.json）。
 * 任何异常都只影响这张卡片：注册失败时 dsh 回落到默认的工具行。
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-bridge',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect } = React;

    const A = '[data-ab]';
    const CSS = `
${A}{--ab-text:var(--dsw-alias-label-primary,#1d2230);--ab-sub:var(--dsw-alias-label-secondary,#5f6673);--ab-cap:var(--dsw-alias-label-caption,#6b7280);
--ab-line:var(--dsw-alias-border-l2,rgba(0,0,0,.1));--ab-bg:var(--dsw-alias-bg-layer-1,#fff);--ab-hover:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));
--ab-ok:var(--dsw-alias-state-success-primary,#1f8a4f);--ab-warn:var(--dsw-alias-state-warn-label,#8a4b00);--ab-bad:var(--dsw-alias-state-error-primary,#c0392b);
--ab-claude:#d97757;color:var(--ab-text);font-size:13.5px;line-height:1.55}
${A}[data-who=antigravity]{--ab-claude:#3b78e7}
${A}[data-ab=card]{display:flex;gap:10px;align-items:flex-start;margin:6px 0;max-width:640px}
${A} .ab-av{width:28px;height:28px;border-radius:50%;background:var(--ab-claude);flex:none;display:flex;align-items:center;justify-content:center}
${A} .ab-box{flex:1;min-width:0;border:1px solid var(--ab-line);border-radius:4px 14px 14px 14px;background:var(--ab-bg);overflow:hidden}
${A} .ab-sec{padding:10px 14px;border-top:1px solid var(--ab-line);display:flex;flex-direction:column;gap:7px}
${A} .ab-head{display:flex;align-items:center;gap:8px;padding:10px 14px 0}
${A} .ab-name{font-weight:600}
${A} .ab-meta{font-size:12px;color:var(--ab-cap)}
${A} .ab-sp{flex:1}
${A} .ab-pill{font-size:12px;font-weight:600;padding:2px 10px;border-radius:99px;white-space:nowrap}
${A} .ab-t-ok{color:var(--ab-ok);background:color-mix(in srgb,var(--ab-ok) 13%,transparent)}
${A} .ab-t-warn{color:var(--ab-warn);background:color-mix(in srgb,var(--ab-warn) 14%,transparent)}
${A} .ab-t-bad{color:var(--ab-bad);background:color-mix(in srgb,var(--ab-bad) 13%,transparent)}
${A} .ab-t-info{color:var(--ab-sub);background:var(--ab-hover)}
${A} .ab-sum{padding:4px 14px 10px}
${A} .ab-label{font-size:12px;color:var(--ab-cap)}
${A} .ab-chg{display:flex;gap:10px;align-items:baseline}
${A} .ab-where{font-size:12px;color:var(--ab-cap);width:72px;flex:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${A} del{color:var(--ab-bad);background:color-mix(in srgb,var(--ab-bad) 11%,transparent);border-radius:3px;padding:0 2px}
${A} ins{text-decoration:none;color:var(--ab-ok);background:color-mix(in srgb,var(--ab-ok) 12%,transparent);border-radius:3px;padding:0 2px}
${A} .ab-why{font-size:12px;color:var(--ab-cap);margin-left:6px}
${A} .ab-dec{background:color-mix(in srgb,var(--ab-claude) 7%,transparent)}
${A} .ab-btns{display:flex;flex-wrap:wrap;gap:6px}
${A} button.ab-btn{height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--ab-line);background:var(--ab-bg);color:var(--ab-text);font:inherit;font-size:12.5px;cursor:pointer}
${A} button.ab-btn:hover{background:var(--ab-hover)}
${A} button.ab-btn.ab-pri{background:var(--ab-claude);border-color:var(--ab-claude);color:#fff}
${A} button.ab-link{border:0;background:none;padding:0;color:var(--dsw-alias-link,#3a55e0);font:inherit;font-size:12.5px;cursor:pointer}
${A} .ab-file{display:flex;align-items:center;gap:10px;padding:7px 10px;border:1px solid var(--ab-line);border-radius:9px}
${A} .ab-ext{width:30px;height:34px;border-radius:5px;background:color-mix(in srgb,#2f5bda 14%,transparent);color:#2f5bda;font-size:9.5px;font-weight:700;display:flex;align-items:center;justify-content:center;flex:none}
${A} .ab-fname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${A} .ab-raw{white-space:pre-wrap;word-break:break-word;max-height:380px;overflow:auto;font-size:12.5px;color:var(--ab-sub)}
${A} .ab-step{display:flex;align-items:center;gap:8px;color:var(--ab-sub)}
${A} .ab-dot{width:8px;height:8px;border-radius:50%;background:var(--ab-claude);animation:ab-pulse 1.2s ease-in-out infinite}
${A} .ab-bar{height:3px;border-radius:99px;background:var(--ab-hover);overflow:hidden}
${A} .ab-bar>div{height:100%;width:30%;background:var(--ab-claude);animation:ab-slide 1.6s ease-in-out infinite}
${A} .ab-note{font-size:12px;color:var(--ab-cap)}
${A} textarea.ab-ownin{box-sizing:border-box;width:100%;resize:vertical;padding:6px 9px;border:1px solid var(--ab-line);border-radius:8px;background:var(--ab-bg);color:var(--ab-text);font:inherit;font-size:13px}
${A}[data-ab=tab]{padding:14px 14px 24px;display:flex;flex-direction:column;gap:16px;height:100%;overflow:auto;box-sizing:border-box}
${A} .ab-h{font-size:12px;font-weight:600;color:var(--ab-cap);letter-spacing:.02em;margin-bottom:6px}
${A} .ab-job{border:1px solid var(--ab-line);border-radius:12px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;background:var(--ab-bg)}
${A} .ab-who{display:flex;align-items:center;gap:8px;font-weight:600}
${A} .ab-who .ab-meta{font-weight:400;margin-left:auto}
${A} .ab-mini{width:20px;height:20px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;color:#fff;font-size:11px;font-weight:700}
${A} .ab-mini.c{background:#d97757} ${A} .ab-mini.d{background:#4d6bfe} ${A} .ab-mini.a{background:#3b78e7}
${A} .ab-empty{font-size:12.5px;color:var(--ab-cap);padding:8px 2px}
${A} .ab-run{border-bottom:1px solid var(--ab-line)}
${A} button.ab-row{all:unset;box-sizing:border-box;width:100%;display:flex;align-items:center;gap:8px;padding:8px 2px;cursor:pointer;font-size:13px}
${A} button.ab-row:hover{background:var(--ab-hover)}
${A} button.ab-row:focus-visible{outline:2px solid var(--dsw-alias-link,#3a55e0);outline-offset:-2px}
${A} .ab-time{font-size:12px;color:var(--ab-cap);width:40px;flex:none;font-variant-numeric:tabular-nums}
${A} .ab-what{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${A} .ab-detail{padding:4px 2px 12px;display:flex;flex-direction:column;gap:8px}
${A} .ab-detail [data-ab=card]{margin:0}
${A} .ab-quota{display:flex;flex-direction:column;gap:6px}
${A} .ab-q{display:flex;align-items:center;gap:8px;font-size:12.5px}
${A} .ab-q .ab-label{width:58px;flex:none}
${A} .ab-qbar{flex:1;height:6px;border-radius:99px;background:var(--ab-hover);overflow:hidden}
${A} .ab-qbar>div{height:100%;border-radius:99px;background:var(--ab-claude)}
${A} .ab-qbar>div.hi{background:var(--ab-bad)}
${A} .ab-qn{width:36px;text-align:right;font-variant-numeric:tabular-nums}
${A} .ab-crew{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
${A} button.ab-mate{all:unset;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:3px;padding:8px 4px 7px;border:1px solid var(--ab-line);border-radius:12px;background:var(--ab-bg);cursor:pointer;text-align:center;min-width:0}
${A} button.ab-mate:hover{background:var(--ab-hover)}
${A} button.ab-mate:focus-visible{outline:2px solid var(--dsw-alias-link,#3a55e0);outline-offset:1px}
${A} button.ab-mate[data-st=waiting]{border-color:var(--ab-bad);background:color-mix(in srgb,var(--ab-bad) 7%,var(--ab-bg))}
${A} .ab-face{width:40px;height:40px;border-radius:50%;background-color:var(--ab-hover);background-size:190% auto;background-position:50% 6%;background-repeat:no-repeat;flex:none;position:relative}
${A} .ab-face i{position:absolute;right:-1px;bottom:-1px;width:11px;height:11px;border-radius:50%;border:2px solid var(--ab-bg);background:#9aa0a6}
${A} .ab-face i.working{background:var(--ab-claude);animation:ab-pulse 1.2s ease-in-out infinite}
${A} .ab-face i.waiting{background:var(--ab-bad);animation:ab-pulse .7s ease-in-out infinite}
${A} .ab-face i.done{background:var(--ab-ok)}
${A} .ab-mate[data-mate=dsh] .ab-face i.working{background:#4d6bfe}
${A} .ab-mate[data-mate=antigravity] .ab-face i.working{background:#7c5cf0}
${A} .ab-mname{font-size:12.5px;font-weight:600;white-space:nowrap}
${A} .ab-mst{font-size:11.5px;color:var(--ab-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
${A} .ab-mst.waiting{color:var(--ab-bad);font-weight:600}
${A} .ab-mq{font-size:10.5px;color:var(--ab-cap);font-variant-numeric:tabular-nums;white-space:nowrap}
${A} .ab-mq.hi{color:var(--ab-bad)}
${A} .ab-qdetail{border:1px solid var(--ab-line);border-radius:12px;padding:10px 12px;display:flex;flex-direction:column;gap:10px;margin-top:6px}
${A} .ab-own{display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid var(--ab-line);border-radius:10px;background:var(--ab-bg);cursor:pointer}
${A} .ab-own:hover{background:var(--ab-hover)}
${A} .ab-own[data-st=waiting]{border-color:var(--ab-bad)}
${A} .ab-own .ab-what{font-size:13px}
${A} .ab-own .ab-sub2{font-size:11.5px;color:var(--ab-cap);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
${A} img.ab-mimg{position:absolute;width:190%;max-width:none;height:auto;left:-45%;top:-4%}
${A} .ab-mini.c,${A} .ab-mini.d,${A} .ab-mini.a{position:relative;overflow:hidden}
${A} .ab-hrow{display:flex;align-items:baseline;gap:8px}
${A} .ab-hrow .ab-h{margin-bottom:6px}
@keyframes ab-pulse{50%{opacity:.35}}
@keyframes ab-slide{0%{transform:translateX(-100%)}100%{transform:translateX(340%)}}
@media (prefers-reduced-motion:reduce){${A} .ab-dot,${A} .ab-bar>div,${A} .ab-face i{animation:none}}
`;

    const parse = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; } };
    const base = (p) => String(p).split('/').pop();
    const ext = (p) => { const m = /\.([a-z0-9]{1,5})$/i.exec(String(p)); return m ? m[1].toUpperCase() : 'FILE'; };
    const dur = (s) => (s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`);
    const KIND = { review: '复核', do: '派活' };
    const WHO = {
      claude: { name: 'Claude', tool: 'ask_claude', mini: 'c', letter: 'C' },
      antigravity: { name: 'Antigravity', tool: 'ask_antigravity', mini: 'a', letter: 'A' },
      dsh: { name: 'dsh', mini: 'd', letter: 'D' },
    };
    const whoOf = (w) => WHO[w] || WHO.claude;
    const FAIL = {
      quota: ['没派', 'Claude 额度到 90% 了，这次没派，dsh 自己做。'],
      timeout: ['超时', '{n} 太久没做完，已停下。'],
      canceled: ['已取消', '已取消。'],
      'claude-limit': ['额度用完', 'Claude 那边额度用完了。'],
      'not-running': ['没开', 'Antigravity 没开，这次 dsh 自己写。'],
      'waiting-user': ['等你回答', '上一张卡片里有事要你定，你回答之前不往下派。'],
      stalled: ['卡住了', 'Antigravity 卡住了，多半在等你在它的窗口里点批准。'],
    };
    const failOf = (code, who) => { const f = FAIL[code]; return f ? [f[0], f[1].replace('{n}', whoOf(who).name)] : ['出错', '']; };

    function readToken() {
      try { const m = /[?&]token=([^&]+)/.exec(String(window.location.search || '')); return m ? decodeURIComponent(m[1]) : ''; } catch { return ''; }
    }

    function Avatar({ who }) {
      const d = who === 'antigravity' ? 'M5 19L12 5l7 14M8.5 13.5h7' : 'M12 4v16M4 12h16M6.3 6.3l11.4 11.4M17.7 6.3L6.3 17.7';
      return h('div', { className: 'ab-av', 'aria-hidden': true },
        h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: '#fff', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d })));
    }

    function Shell({ who, meta, pill, tone, children }) {
      // 样式随组件渲染（dsh 规矩：不往 document.head/body 写东西）
      return h('div', { 'data-ab': 'card', 'data-who': who || 'claude' }, h('style', null, CSS), h(Avatar, { who }),
        h('div', { className: 'ab-box' },
          h('div', { className: 'ab-head' }, h('span', { className: 'ab-name' }, whoOf(who).name), h('span', { className: 'ab-meta' }, meta),
            h('span', { className: 'ab-sp' }), pill ? h('span', { className: `ab-pill ab-t-${tone || 'info'}` }, pill) : null),
          children));
    }

    /** 进行中：每 2 秒取一次进度。 */
    // 侧边栏"助手动态"：apply 里拿到 sidebarRight 后填上
    const TAB_KIND = 'agentBridgeActivity';
    const TAB_ID = 'dsh-agent-bridge/activity';
    let openActivity = null;
    // 2026-11-18 用户要求：助手动态默认最窄。右侧栏宽度是 dsh 全局共用的（首次打开占 45%，最窄 300px），
    // 每次启动 dsh 只在助手动态第一次显示时缩一次，之后用户怎么拉都不管。用的是 ctx.layout.panels.setRightbar（拖边框调的那个，非公开接口），拿不到就什么都不做。
    let narrowRightbar = null, narrowed = false, tabShown = false;
    const narrowOnce = () => {
      tabShown = true;
      if (narrowed || !narrowRightbar) return;
      narrowed = true;
      setTimeout(() => { try { narrowRightbar(); } catch (e) { console.error('[agent-bridge-ui] 右侧栏缩窄失败：', e && e.message ? e.message : e); } }, 0);
    };
    const autoOpened = new Set();

    function Running({ who, kind, task, autoKey }) {
      useEffect(() => {   // 派活一开始就自动打开侧边栏（用户 2026-11-17 定）；同一次只开一回
        if (!autoKey || autoOpened.has(autoKey) || !openActivity) return;
        autoOpened.add(autoKey);
        try { openActivity(); } catch (e) { console.error('[agent-bridge-ui] 打开助手动态失败：', e && e.message ? e.message : e); }
      }, [autoKey]);
      const [p, setP] = useState(null);
      const [t0] = useState(() => Date.now());
      const [, tick] = useState(0);
      useEffect(() => {
        let alive = true;
        const get = async () => {
          try {
            const tk = readToken();
            const q = [who === 'antigravity' ? 'who=antigravity' : '', tk ? 'token=' + encodeURIComponent(tk) : ''].filter(Boolean).join('&');
            const r = await fetch('/agent-bridge/progress' + (q ? '?' + q : ''), { cache: 'no-store' });
            const v = await r.json();
            if (alive && v && v.status === 'working') setP(v);
          } catch { }
          if (alive) tick((n) => n + 1);
        };
        get();
        const id = setInterval(get, 2000);
        return () => { alive = false; clearInterval(id); };
      }, []);
      const since = p && p.since ? p.since : t0;
      const secs = Math.max(0, Math.round((Date.now() - since) / 1000));
      return h(Shell, { who, meta: `${who === 'antigravity' ? '写文本' : KIND[kind] || '派活'} · 已 ${dur(secs)}`, pill: '进行中', tone: 'info' },
        h('div', { className: 'ab-sum' }, task || '…'),
        h('div', { className: 'ab-sec' },
          h('div', { className: 'ab-step' }, h('span', { className: 'ab-dot' }), p && p.step ? `正在：${p.step}` : who === 'antigravity' ? '正在写…' : '正在读任务单…',
            p && p.steps ? h('span', { className: 'ab-note' }, `（第 ${p.steps} 步）`) : null),
          h('div', { className: 'ab-bar' }, h('div')),
          openActivity ? h('button', { type: 'button', className: 'ab-link', style: { alignSelf: 'flex-start' }, onClick: () => openActivity() }, '在侧边栏看进度') : null));
    }

    // 2026-11-20 用户反馈：一张卡片有好几件要定时，每点一个就把输入框整个换掉，只能一件件回。
    // 现在选择记在卡片（Result）上，每次点选都把这张卡片里所有已选的拼成一条草稿；「我自己说」在卡片里直接写，写的字也一起拼进去。
    // pick：{ o: 选项 } 或 { own: 自己写的话 }；再点一次已选的 = 取消。
    function Decision({ d, pick, setPick, total, done }) {
      const own = !!pick && 'own' in pick;
      return h('div', { className: 'ab-sec ab-dec' },
        h('div', { className: 'ab-label', style: { color: 'var(--ab-warn)' } }, total > 1 ? '需要你定（可以全选完一起发）' : '需要你定'),
        h('div', null, d.question),
        h('div', { className: 'ab-btns' },
          ...(d.options.length ? d.options : []).map((o, i) => h('button', {
            key: i, type: 'button', className: 'ab-btn' + (pick && pick.o === o ? ' ab-pri' : ''),
            onClick: () => setPick(pick && pick.o === o ? null : { o }),
          }, o)),
          h('button', { type: 'button', className: 'ab-btn' + (own ? ' ab-pri' : ''), onClick: () => setPick(own ? null : { own: '' }) }, '我自己说')),
        own ? h('textarea', {
          className: 'ab-ownin', rows: 2, placeholder: '在这里写，会和其他选择一起填到输入框', value: pick.own,
          onChange: (e) => setPick({ own: e.target.value }),
        }) : null,
        pick ? h('div', { className: 'ab-note' }, total > 1
          ? `已填到输入框（这张卡片 ${done}/${total} 件已选），都选完再一起发。`
          : '已填到输入框，确认后发给 dsh。') : null);
    }

    /** 把一张卡片里所有已选的拼成一条草稿，按问题顺序，一件一行。 */
    function draftOf(decisions, picks) {
      return decisions.map((d, i) => {
        const p = picks[i];
        if (!p) return null;
        return `关于"${d.question}"：${'own' in p ? p.own : p.o}`;
      }).filter((x) => x != null).join('\n');
    }

    function Result({ who, kind, r, raw, openFile, fill }) {
      const ag = who === 'antigravity';
      const [open, setOpen] = useState(ag);   // Antigravity 的全文就是成品，默认展开
      const [copied, setCopied] = useState(false);
      const [picks, setPicks] = useState({});   // 放在最后：测试的假 React 按顺序发 state
      if (!r) {
        return h(Shell, { who, meta: KIND[kind] || '派活', pill: '看原文', tone: 'info' }, h('div', { className: 'ab-sec' }, h('div', { className: 'ab-raw' }, raw || '（没有返回内容）')));
      }
      const meta = `${ag ? '写文本' : KIND[r.kind] || KIND[kind] || '派活'}${r.durationSec ? ' · 用时 ' + dur(r.durationSec) : ''}`;
      if (!r.ok) {
        const [pill, text] = failOf(r.code, who);
        return h(Shell, { who, meta, pill, tone: r.code === 'canceled' || r.code === 'waiting-user' ? 'info' : 'bad' }, h('div', { className: 'ab-sum' }, text || r.message || '出错了'),
          text && r.message ? h('div', { className: 'ab-sec' }, h('div', { className: 'ab-note' }, r.message)) : null);
      }
      const c = r.card;
      const files = Array.isArray(r.filesChanged) ? r.filesChanged : [];
      const denied = Array.isArray(r.permissionDenials) ? r.permissionDenials : [];
      const firstLine = String(r.report || '').split('\n').find((l) => l.trim()) || '';
      const sections = [];
      if (c && c.changes && c.changes.length) {
        sections.push(h('div', { className: 'ab-sec', key: 'chg' }, h('div', { className: 'ab-label' }, `改动 ${c.changes.length} 处`),
          ...c.changes.map((x, i) => h('div', { className: 'ab-chg', key: i },
            h('span', { className: 'ab-where', title: x.where }, x.where || '—'),
            h('span', null, x.from ? h('del', null, x.from) : null, x.from && x.to ? ' → ' : null, x.to ? h('ins', null, x.to) : null,
              x.why ? h('span', { className: 'ab-why' }, x.why) : null)))));
      }
      if (c && Array.isArray(c.decisions) && c.decisions.length) {
        const decs = c.decisions, cur = picks || {}, done = Object.keys(cur).length;
        decs.forEach((d, i) => sections.push(h(Decision, {
          d, key: 'd' + i, pick: cur[i], total: decs.length, done,
          setPick: (p) => {
            const next = Object.assign({}, cur);
            if (p) next[i] = p; else delete next[i];
            setPicks(next);
            fill(draftOf(decs, next));   // 全取消时填空串 = 清空输入框
          },
        })));
      }
      if (files.length) {
        sections.push(h('div', { className: 'ab-sec', key: 'files' }, h('div', { className: 'ab-label' }, '改过的文件'),
          ...files.map((f, i) => h('div', { className: 'ab-file', key: i, title: f },
            h('span', { className: 'ab-ext' }, ext(f)), h('span', { className: 'ab-fname' }, base(f)),
            openFile ? h('button', { type: 'button', className: 'ab-link', onClick: () => openFile(f) }, '打开') : null))));
      }
      if (denied.length) {
        sections.push(h('div', { className: 'ab-sec', key: 'deny' }, h('div', { className: 'ab-label', style: { color: 'var(--ab-bad)' } }, `有 ${denied.length} 个操作被拦下`),
          ...denied.slice(0, 5).map((d, i) => h('div', { className: 'ab-note', key: i }, `${d.tool}：${d.input}`))));
      }
      const rawLabel = ag ? '全文' : 'Claude 原话';
      const copyAll = () => { try { navigator.clipboard.writeText(r.report || ''); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { } };
      sections.push(h('div', { className: 'ab-sec', key: 'raw' },
        h('div', { style: { display: 'flex', gap: 16 } },
          h('button', { type: 'button', className: 'ab-link', onClick: () => setOpen(!open), 'aria-expanded': open }, open ? `▾ 收起 ${rawLabel}` : `▸ 看 ${rawLabel}`),
          ag ? h('button', { type: 'button', className: 'ab-link', onClick: copyAll }, copied ? '已复制' : '复制全文') : null,
          !ag && r.sessionId ? h('button', { type: 'button', className: 'ab-link', onClick: () => fill(null, `cd ${JSON.stringify(r.cwd)} && claude -r ${r.sessionId}`) }, '复制接着聊的命令') : null),
        open ? h('div', { className: 'ab-raw', style: ag ? { color: 'var(--ab-text)', fontSize: 13.5, maxHeight: 520 } : null }, r.report || '') : null));
      return h(Shell, { who, meta, pill: c && c.verdict ? c.verdict : '完成', tone: c ? c.tone : 'ok' },
        h('div', { className: 'ab-sum' }, (c && c.summary) || firstLine),
        ...sections);
    }

    function AskClaudeRow(props) {
      try {
        const block = props.block || {};
        const settled = props.phase === 'result' || 'kind' in block;
        const args = parse((settled ? block.call && block.call.argsRaw : block.argsRaw) || '') || {};
        const who = props.who || 'claude';
        const kind = args.kind === 'review' ? 'review' : 'do';
        const task = String(args.task || '').split('\n').find((l) => l.trim()) || '';
        if (!settled) return h(Running, { who, kind, task: task.trim().slice(0, 80), autoKey: props.autoKey });
        const raw = (block.content || []).map((x) => (x && x.type === 'text' ? x.text : '')).join('\n');
        const fill = (draft, copy) => {
          const text = copy || draft;
          if (draft != null && props.inputActions && typeof props.inputActions.setDraft === 'function') { props.inputActions.setDraft(draft); return; }
          if (text) try { navigator.clipboard.writeText(text); } catch { }
        };
        return h(Result, { who, kind, r: parse(raw), raw, openFile: props.openFile, fill });
      } catch (e) {
        console.error('[agent-bridge-ui] 卡片渲染失败：', e && e.message ? e.message : e);
        return h('div', { style: { fontSize: 12, opacity: 0.7 } }, '助手卡片显示失败，见控制台 agent-bridge-ui');
      }
    }

    /** 折叠里的工具行：一行小字。 */
    function AskClaudeMini(props) {
      const block = props.block || {};
      const args = parse(('kind' in block ? block.call && block.call.argsRaw : block.argsRaw) || '') || {};
      return h('div', { style: { fontSize: 12.5, lineHeight: '24px', color: 'var(--dsw-alias-label-secondary,#5f6673)' } },
        `交给 Claude ${KIND[args.kind === 'review' ? 'review' : 'do']} · 结果见卡片`);
    }
    function AskAgMini() {
      return h('div', { style: { fontSize: 12.5, lineHeight: '24px', color: 'var(--dsw-alias-label-secondary,#5f6673)' } }, '交给 Antigravity 写 · 结果见卡片');
    }

    // ---------- 右侧边栏"助手动态" ----------
    const api = async (path) => {
      const tk = readToken();
      const r = await fetch(path + (tk ? (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(tk) : ''), { cache: 'no-store' });
      return r.json();
    };
    const hhmm = (t) => { const d = new Date(t); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const WHAT = { 'dsh->claude': { review: '让 Claude 复核', do: '派给 Claude' }, 'claude->dsh': { review: 'Claude 请 dsh 复核', do: 'Claude 派给 dsh' }, 'dsh->antigravity': { do: '让 Antigravity 写' }, 'claude->antigravity': { do: 'Claude 派给 Antigravity' } };
    const doerOf = (dir) => (dir === 'claude->dsh' ? 'dsh' : /->antigravity$/.test(dir) ? 'antigravity' : 'claude');
    const whatOf = (r) => (WHAT[r.dir] || WHAT['dsh->claude'])[r.kind] || '派活';
    const avatarUrl = (who) => { const tk = readToken(); return `/agent-bridge/avatar/${who}.webp` + (tk ? '?token=' + encodeURIComponent(tk) : ''); };
    // 桌宠头像；读不到图就露出底下的字母圆点（不用 state：测试的假 React 按顺序发 state）
    const Mini = ({ who }) => h('span', { className: 'ab-mini ' + whoOf(who).mini, 'aria-hidden': true }, whoOf(who).letter,
      h('img', { className: 'ab-mimg', src: avatarUrl(who), alt: '', onError: (e) => { e.currentTarget.style.display = 'none'; } }));
    const PET = { dsh: '哦鲸鲸', claude: 'Claude娘', antigravity: '星喵' };
    const ST = { waiting: '等你批准', working: '干活中', done: '刚做完', idle: '闲着' };
    const ago = (secs) => (secs >= 3600 ? `${Math.floor(secs / 3600)} 小时` : secs >= 60 ? `${Math.floor(secs / 60)} 分` : `${secs} 秒`);
    const jumpTo = (who, cwd) => {
      const tk = readToken();
      fetch(`/agent-bridge/open?who=${who}&cwd=${encodeURIComponent(cwd || '')}` + (tk ? '&token=' + encodeURIComponent(tk) : ''), { method: 'POST', cache: 'no-store' }).catch(() => { });
    };
    /** 一位的总状态：等批准 > 干活 > 刚做完 > 闲着；count = 在忙的个数 */
    function mateState(who, v) {
      const own = (v.own || []).filter((x) => x.who === who), act = v.active.filter((j) => j.who === who);
      const st = own.some((x) => x.state === 'waiting') ? 'waiting' : (own.some((x) => x.state === 'working') || act.length) ? 'working' : own.some((x) => x.state === 'done') ? 'done' : 'idle';
      return { st, n: own.filter((x) => x.state !== 'done').length + act.length };
    }
    function quotaLine(who, v) {
      if (who === 'claude') { const u = v.usage; if (!u || !u.known) return null; return { text: `5h ${u.fiveHourPct ?? '—'}% · 周 ${u.weekPct ?? '—'}%`, hi: u.fiveHourPct >= 90 || u.weekPct >= 90 }; }
      if (who === 'antigravity') {
        const u = v.agUsage; if (!u || !u.known || !Array.isArray(u.rows)) return null;
        const f = u.rows.find((x) => /5/.test(x.label)), w = u.rows.find((x) => /周/.test(x.label));
        return { text: `5h ${f ? f.pct : '—'}% · 周 ${w ? w.pct : '—'}%`, hi: u.rows.some((x) => x.pct >= 90) };
      }
      return null;
    }
    function Mate({ who, v, onQuota }) {
      const { st, n } = mateState(who, v), q = quotaLine(who, v);
      const label = who === 'dsh' ? (v.active.some((j) => j.who !== 'dsh') ? '在等她们交活' : v.active.length ? '在做 Claude 派的活' : '陪着你') : (ST[st] + (n > 1 ? ` ${n} 个` : ''));
      const firstWait = (v.own || []).find((x) => x.who === who && x.state === 'waiting');
      return h('button', { type: 'button', className: 'ab-mate', 'data-st': st, 'data-mate': who, title: who === 'dsh' ? '' : (q ? '点：跳过去 · 点额度：看详情' : '点：跳过去'),
          onClick: (e) => { if (e.target && e.target.closest && e.target.closest('.ab-mq')) { onQuota(); return; } if (who !== 'dsh') jumpTo(who, firstWait ? firstWait.cwd : ''); } },
        h('div', { className: 'ab-face', style: { backgroundImage: `url('${avatarUrl(who)}')` } }, h('i', { className: who === 'dsh' ? (v.active.length ? 'working' : '') : st })),
        h('div', { className: 'ab-mname' }, PET[who]),
        h('div', { className: 'ab-mst ' + (st === 'waiting' && who !== 'dsh' ? 'waiting' : '') }, label),
        q ? h('div', { className: 'ab-mq' + (q.hi ? ' hi' : '') }, q.text) : h('div', { className: 'ab-mq' }, who === 'dsh' ? 'DeepSeek' : ' '));
    }
    /** 用户自己在 VS Code / Antigravity 里开的任务，点一下跳过去 */
    function OwnRow({ x, now }) {
      const secs = Math.max(0, Math.round((now - x.since) / 1000)), tone = x.state === 'waiting' ? 'bad' : x.state === 'done' ? 'ok' : 'info';
      const where = x.who === 'claude' ? (base(x.cwd) || 'Claude Code') : 'Antigravity';
      const sub = [where, x.state === 'done' ? '' : `已 ${ago(secs)}`, x.subs ? `开会 ${x.subs} 个` : ''].filter(Boolean).join(' · ');
      return h('div', { className: 'ab-own', 'data-st': x.state, role: 'button', tabIndex: 0, title: '跳到 ' + (x.who === 'claude' ? 'VS Code' : 'Antigravity'),
          onClick: () => jumpTo(x.who, x.cwd), onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jumpTo(x.who, x.cwd); } } },
        h(Mini, { who: x.who }),
        h('div', { style: { flex: 1, minWidth: 0 } }, h('div', { className: 'ab-what' }, x.title || (x.who === 'claude' ? '（还没有标题）' : '（未命名对话）')), h('div', { className: 'ab-sub2' }, sub)),
        h('span', { className: `ab-pill ab-t-${tone}` }, x.state === 'waiting' ? '去批准' : ST[x.state]));
    }

    function ActiveJob({ j, now }) {
      const secs = Math.max(0, Math.round((now - j.since) / 1000));
      return h('div', { className: 'ab-job' },
        h('div', { className: 'ab-who' }, h(Mini, { who: j.who }), j.who === 'dsh' ? 'dsh 在做（Claude 派的）' : j.who === 'antigravity' ? 'Antigravity 在写' : `Claude 在${KIND[j.kind] || '做'}`, h('span', { className: 'ab-meta' }, `已 ${dur(secs)}`)),
        j.task ? h('div', null, j.task) : null,
        h('div', { className: 'ab-step' }, h('span', { className: 'ab-dot' }), j.step ? `正在：${j.step}` : '处理中…', j.steps ? h('span', { className: 'ab-note' }, `（第 ${j.steps} 步）`) : null),
        h('div', { className: 'ab-note' }, base(j.cwd)),
        h('div', { className: 'ab-bar' }, h('div')));
    }

    function RunDetail({ run, fill }) {
      const [r, setR] = useState(undefined);
      useEffect(() => { let alive = true; api('/agent-bridge/report?id=' + run.id).then((v) => alive && setR(v && v.ok ? v.report : null)).catch(() => alive && setR(null)); return () => { alive = false; }; }, [run.id]);
      if (r === undefined) return h('div', { className: 'ab-detail ab-note' }, '读取中…');
      if (r === null) return h('div', { className: 'ab-detail ab-note' }, run.hasReport ? '这份汇报找不到了（只保留最近 200 份）。' : '这次是 11-17 之前派的，当时还没存汇报全文。');
      if (run.dir === 'dsh->claude' || /->antigravity$/.test(run.dir)) return h('div', { className: 'ab-detail' }, h(Result, { who: doerOf(run.dir), kind: run.kind, r, raw: r.report, fill }));
      const files = Array.isArray(r.filesChanged) ? r.filesChanged : [];
      return h('div', { className: 'ab-detail' },
        r.ok ? null : h('div', { className: 'ab-note', style: { color: 'var(--ab-bad)' } }, r.message || '出错了'),
        files.length ? h('div', { className: 'ab-note' }, '改过的文件：' + files.map(base).join('、')) : null,
        h('div', { className: 'ab-raw' }, r.report || '（没有汇报）'));
    }

    function RunRow({ run, open, toggle, fill }) {
      const tone = run.ok ? 'ok' : run.code === 'canceled' ? 'info' : 'bad';
      return h('div', { className: 'ab-run' },
        h('button', { type: 'button', className: 'ab-row', onClick: toggle, 'aria-expanded': open },
          h('span', { className: 'ab-time' }, hhmm(run.at)), h(Mini, { who: doerOf(run.dir) }),
          h('span', { className: 'ab-what', title: run.task || run.cwd }, `${whatOf(run)} · ${run.task || base(run.cwd)}`),
          h('span', { className: 'ab-meta' }, dur(run.secs)),
          h('span', { className: `ab-pill ab-t-${tone}` }, run.ok ? (run.files ? `改 ${run.files}` : '完成') : failOf(run.code, doerOf(run.dir))[0])),
        open ? h(RunDetail, { run, fill }) : null);
    }

    function Quota({ u }) {
      if (!u || !u.known) return h('div', { className: 'ab-empty' }, '读不到 Claude 额度。');
      const row = (label, pct, reset) => h('div', { className: 'ab-q' }, h('span', { className: 'ab-label' }, label),
        h('div', { className: 'ab-qbar' }, h('div', { className: pct >= 90 ? 'hi' : '', style: { width: Math.min(100, pct || 0) + '%' } })),
        h('span', { className: 'ab-qn' }, `${pct ?? '—'}%`), reset ? h('span', { className: 'ab-note' }, reset + ' 重置') : null);
      return h('div', { className: 'ab-quota' }, row('5 小时', u.fiveHourPct, u.fiveHourResetsAt), row('每周', u.weekPct, u.weekResetsAt),
        u.stale ? h('div', { className: 'ab-note' }, `数据是 ${u.ageMinutes} 分钟前的，可能偏低。`) : null);
    }

    function AgQuota({ u }) {
      if (!u || !u.known || !Array.isArray(u.rows)) return h('div', { className: 'ab-empty' }, (u && u.note) || '读不到 Antigravity 额度。');
      return h('div', { className: 'ab-quota', 'data-who': 'antigravity' }, ...u.rows.map((x, i) => h('div', { className: 'ab-q', key: i },
        h('span', { className: 'ab-label', style: { width: 78 } }, x.label),
        h('div', { className: 'ab-qbar' }, h('div', { className: x.pct >= 90 ? 'hi' : '', style: { width: Math.min(100, x.pct || 0) + '%', background: x.pct >= 90 ? undefined : '#3b78e7' } })),
        h('span', { className: 'ab-qn' }, `${x.pct ?? '—'}%`), x.resetsAt ? h('span', { className: 'ab-note' }, x.resetsAt + ' 重置') : null)));
    }

    function ActivityTab(props) {
      const [v, setV] = useState(null);
      const [err, setErr] = useState(false);
      const [open, setOpen] = useState(null);
      const [allRuns, setAllRuns] = useState(false);
      const [showQ, setShowQ] = useState(false);
      useEffect(() => {
        let alive = true;
        const get = () => api('/agent-bridge/activity').then((x) => { if (alive) { setV(x); setErr(false); } }).catch(() => alive && setErr(true));
        narrowOnce();
        get(); const id = setInterval(get, 2000);
        return () => { alive = false; clearInterval(id); };
      }, []);
      const fill = (draft, copy) => {
        if (draft != null && props.inputActions && typeof props.inputActions.setDraft === 'function') { props.inputActions.setDraft(draft); return; }
        if (copy || draft) try { navigator.clipboard.writeText(copy || draft); } catch { }
      };
      if (!v) return h('div', { 'data-ab': 'tab' }, h('style', null, CSS), h('div', { className: 'ab-empty' }, err ? '连不上 agent-bridge 插件。' : '读取中…'));
      if (!v.ok || !Array.isArray(v.active) || !Array.isArray(v.runs)) {   // 后台还是旧版本（11-17 实测：界面热更新了、后台没有）
        return h('div', { 'data-ab': 'tab' }, h('style', null, CSS), h('div', { className: 'ab-empty' }, 'agent-bridge 后台还是旧版本，读不到动态。请完全退出 dsh（⌘Q）再打开。'));
      }
      const now = v.now || Date.now(), own = Array.isArray(v.own) ? v.own : [];
      // 2026-11-18 用户要求：紧凑布局——顶上三位一排（状态 + 额度小字，点额度展开详情）；「正在做」合并派出去的活和用户自己开的任务；今天的记录先显示 5 条
      const RUNS_SHOWN = 5, runs = allRuns ? v.runs : v.runs.slice(0, RUNS_SHOWN);
      return h('div', { 'data-ab': 'tab' }, h('style', null, CSS),
        h('section', null,
          h('div', { className: 'ab-crew' }, ...['dsh', 'claude', 'antigravity'].map((w) => h(Mate, { who: w, v, key: w, onQuota: () => setShowQ(!showQ) }))),
          showQ ? h('div', { className: 'ab-qdetail' },
            h('div', null, h('div', { className: 'ab-h' }, 'Claude 额度'), h(Quota, { u: v.usage })),
            'agUsage' in v ? h('div', null, h('div', { className: 'ab-h' }, 'Antigravity 额度（Gemini）'), h(AgQuota, { u: v.agUsage })) : null) : null),
        h('section', null, h('div', { className: 'ab-h' }, '正在做'),
          (v.active.length || own.length) ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            ...own.filter((x) => x.state === 'waiting').map((x) => h(OwnRow, { x, now, key: x.who + x.id })),
            ...v.active.map((j, i) => h(ActiveJob, { j, now, key: 'job' + i })),
            ...own.filter((x) => x.state !== 'waiting').map((x) => h(OwnRow, { x, now, key: x.who + x.id })))
            : h('div', { className: 'ab-empty' }, '现在没人在忙。')),
        h('section', null, h('div', { className: 'ab-hrow' }, h('div', { className: 'ab-h' }, `今天派的活 · ${v.runs.length} 次`), h('span', { className: 'ab-sp' }),
            v.runs.length > RUNS_SHOWN ? h('button', { type: 'button', className: 'ab-link', onClick: () => setAllRuns(!allRuns) }, allRuns ? '收起' : `全部 ${v.runs.length} 条`) : null),
          v.runs.length ? h('div', null, ...runs.map((run) => h(RunRow, { run, key: run.id, open: open === run.id, toggle: () => setOpen(open === run.id ? null : run.id), fill })))
            : h('div', { className: 'ab-empty' }, '今天还没派过活。')));
    }

    function GuideIcon(p) {
      return h('svg', { viewBox: '0 0 48 48', width: '100%', height: '100%', className: p && p.className, fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', 'aria-hidden': true },
        h('circle', { cx: 16, cy: 20, r: 7 }), h('circle', { cx: 32, cy: 28, r: 7 }), h('path', { d: 'M22 17h9M26 31h-9' }));
    }

    // ---------- 对话节点：ask_claude / ask_antigravity 调用 → 整轮级别的卡片 ----------
    const NODE = 'agent-bridge-claude';   // 节点 kind 沿用旧名，免得旧会话里的卡片认不出
    const TOOL_WHO = { ask_claude: 'claude', ask_antigravity: 'antigravity' };
    const calls = new Map();   // 见过的调用 id → who；结果事件只认这些
    const definition = {
      kind: NODE,
      target: 'chat',
      match: (ev) => {
        if (!ev || !ev.data) return null;
        if (ev.type === 'tool/call' && TOOL_WHO[ev.data.name]) { const id = String(ev.data.callId); calls.set(id, TOOL_WHO[ev.data.name]); return { id: 'ab-' + id, role: 'start' }; }
        // dsh 有时把派活写在 run_code 脚本里间接调用（2026-12-03 回购 PPT 那次），只有 ptc-dispatch 事件，没有 tool/call
        if (ev.type === 'tool/ptc-dispatch-start' && TOOL_WHO[ev.data.name]) { const id = String(ev.data.subCallId); calls.set(id, TOOL_WHO[ev.data.name]); return { id: 'ab-' + id, role: 'start' }; }
        if (ev.type === 'tool/ptc-dispatch' && calls.has(String(ev.data.subCallId))) return { id: 'ab-' + String(ev.data.subCallId), role: 'update' };
        if (ev.type === 'tool/result') {
          const id = String(ev.data.message && ev.data.message.source ? ev.data.message.source.callId : '');
          if (calls.has(id) && (ev.surfaceOp === undefined || ev.surfaceOp === 'append')) return { id: 'ab-' + id, role: 'update' };
        }
        return null;
      },
      start: (_c, m) => { const a = m.event.data.arguments; return { who: TOOL_WHO[m.event.data.name] || 'claude', argsRaw: a && typeof a === 'object' ? JSON.stringify(a) : String(a || ''), result: null }; },
      update: (c, m) => {
        if (m.event.type === 'tool/ptc-dispatch') { const d = m.event.data; return { ...c.state, result: { content: Array.isArray(d.content) ? d.content : [], isError: d.isError === true } }; }
        if (m.event.type !== 'tool/result') return c.state;
        const msg = m.event.data.message || {};
        return { ...c.state, result: { content: Array.isArray(msg.content) ? msg.content : [], isError: msg.isError === true } };
      },
      buildViewNode: (c) => {
        if (c.start === undefined || c.state === undefined) return null;
        return { key: c.key, kind: NODE, id: c.id, target: 'chat', anchorSeq: c.start.event.seq, location: c.start.location, visibility: 'visible', groupTree: 'turn', data: c.state };
      },
    };

    /** conversation.chat.node 的渲染器：把节点数据换成工具行的 phase/block 形状，复用同一张卡。 */
    function ClaudeNode(props) {
      const d = (props.node && props.node.data) || {};
      const block = d.result ? { kind: 'tool-result', call: { argsRaw: d.argsRaw }, content: d.result.content, isError: d.result.isError } : { argsRaw: d.argsRaw };
      return h(AskClaudeRow, { who: d.who || 'claude', phase: d.result ? 'result' : 'start', block, openFile: props.openFile, inputActions: props.inputActions, autoKey: props.node && props.node.id });
    }

    const tabDefinition = {
      id: TAB_ID, kind: TAB_KIND, title: () => '助手动态',
      guide: [{ id: 'activity', commandId: 'agentBridge.activity', order: 50, title: () => '助手动态', description: () => '哦鲸鲸、Claude娘、星喵在做什么（含你自己在 VS Code / Antigravity 开的任务）、今天派过的活', icon: GuideIcon }],
    };
    /** 右侧边栏标签页（同 dsh 自带的定时任务页：类型进 sidebarRightTabs，内容挂 sidebar.right.pane.tab）。缺服务时只是没有侧边栏。 */
    function applySidebar(ctx, eff) {
      if (typeof ctx.inject !== 'function') return;
      ctx.inject(['sidebarRight', 'sidebarRightTabs'], (c) => {
        const e2 = (fn, label) => { try { c.effect(fn, label); } catch (e) { console.error(`[agent-bridge-ui] ${label} 失败：`, e && e.message ? e.message : e); } };
        e2(() => c.sidebarRightTabs.register(tabDefinition), 'agent-bridge-ui: 助手动态类型');
        e2(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, ActivityTab)), 'agent-bridge-ui: 助手动态内容');
        openActivity = () => c.sidebarRight.openTab(TAB_KIND);
        e2(() => () => { openActivity = null; }, 'agent-bridge-ui: 助手动态收尾');
        // 不声明就读 ctx.layout 会被 dsh 拦下（cannot get property without inject），所以单独 inject；缺 layout 只是不缩窄
        if (typeof c.inject === 'function') c.inject(['layout'], (lc) => {
          e2(() => {
            narrowRightbar = () => { const p = lc.layout && lc.layout.panels; if (p && typeof p.setRightbar === 'function') p.setRightbar(300); };
            if (tabShown) narrowOnce();   // 助手动态比 layout 先显示出来（启动时恢复的标签）
            return () => { narrowRightbar = null; };
          }, 'agent-bridge-ui: 助手动态默认最窄');
        });
        if (typeof c.inject === 'function') c.inject(['shortcuts'], (s) => {
          try {
            s.effect(() => s.shortcuts.register({
              id: 'agentBridge.activity', label: () => '助手动态', aliases: ['assistant activity', 'agent bridge'], defaults: {},
              regions: ['page', 'editable', 'terminal'], modals: [],
              resolve: ({ target }) => {
                const t = c.sidebarRight.commandTarget(target);
                return t === undefined ? { status: 'blocked', reason: '请先打开一个会话' } : { status: 'handled', run: () => c.sidebarRight.openTabFromTarget(TAB_KIND, t) };
              },
            }), 'agent-bridge-ui: 助手动态入口');
          } catch (e) { console.error('[agent-bridge-ui] 导航页入口注册失败：', e && e.message ? e.message : e); }
        });
      });
    }

    // 收工键（2026-11-27 用户要求：收工时不想打字说"做完了"）：输入框发送键左边一个小按钮，
    // 点一下 = 填好收工指令并直接发送（inputActions.setDraft + submit）。交接格式照 Claude 的 /wrap 技能，两边 NEXT.md 一致。
    // 没有 submit（dsh 版本变了）就只填进输入框，用户按回车。
    const WRAP_PROMPT = '收工。照 ~/.claude/skills/wrap/SKILL.md 的步骤（和 Claude 的 /wrap 同一套格式），把这段会话的工作进度写进所属项目的 .claude/handoff/NEXT.md：'
      + '先定是哪个项目文件夹，先读已有的 NEXT.md 再更新，按模板写目标 / now / 当前状态 / 有效方法 / 试过不通 / 待办 / 关键文件；本段我定下的长期规矩写进该项目的 AGENTS.md。'
      + '不用问我，写完用一句话告诉我写进了哪个项目。';
    function WrapButton(props) {
      const [done, setDone] = useState(0);
      const ia = props && props.inputActions;
      if (!ia || typeof ia.setDraft !== 'function') return null;
      const auto = typeof ia.submit === 'function';
      const click = () => {
        try { ia.setDraft(WRAP_PROMPT); if (auto) ia.submit(); setDone(Date.now()); setTimeout(() => setDone(0), 4000); }
        catch (e) { console.error('[agent-bridge-ui] 收工键失败：', e && e.message ? e.message : e); }
      };
      return h('button', {
        type: 'button', onClick: click, 'data-ab-wrap': '1',
        title: auto ? '收工：让 dsh 把进度写进项目 NEXT.md（点一下直接发送）' : '收工：填好收工指令，按回车发送',
        style: { height: 26, padding: '0 10px', borderRadius: 99, border: '1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12))',
          background: done ? 'var(--dsw-alias-state-success-primary,#1f8a4f)' : 'transparent', color: done ? '#fff' : 'var(--dsw-alias-label-secondary,#5f6673)',
          font: 'inherit', fontSize: 12.5, cursor: 'pointer', whiteSpace: 'nowrap' },
      }, done ? '已收工 ✓' : '收工');
    }

    const inject = ['slots', 'uiConversation'];
    function apply(ctx) {
      const eff = (fn, label) => { try { if (typeof ctx.effect === 'function') ctx.effect(fn, label); else fn(); } catch (e) { console.error(`[agent-bridge-ui] ${label} 失败（不影响别的界面）：`, e && e.message ? e.message : e); } };
      if (!ctx.slots || typeof ctx.slots.inject !== 'function') { console.error('[agent-bridge-ui] ctx.slots 不可用，卡片不出现'); return; }
      eff(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'agent-bridge-wrap', order: 50, label: '收工' }, WrapButton)), 'agent-bridge-ui: 收工键');
      try { applySidebar(ctx, eff); } catch (e) { console.error('[agent-bridge-ui] 侧边栏注册失败（卡片不受影响）：', e && e.message ? e.message : e); }
      if (ctx.uiConversation && ctx.uiConversation.events) {
        eff(() => ctx.uiConversation.events.register(definition), 'agent-bridge-ui: 对话节点');
        eff(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: NODE }, ClaudeNode)), 'agent-bridge-ui: 卡片渲染器');
        eff(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'ask_claude' }, AskClaudeMini)), 'agent-bridge-ui: 折叠里的一行');
        eff(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'ask_antigravity' }, AskAgMini)), 'agent-bridge-ui: 折叠里的一行（Antigravity）');
      } else {
        // 没有 uiConversation（dsh 版本变了）：退回到工具行上画整张卡
        eff(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'ask_claude' }, AskClaudeRow)), 'agent-bridge-ui: 工具行卡片');
        eff(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'ask_antigravity' }, (p) => h(AskClaudeRow, { ...p, who: 'antigravity' }))), 'agent-bridge-ui: 工具行卡片（Antigravity）');
      }
    }
    exports.apply = apply;
    exports.inject = inject;
    exports.AskClaudeRow = AskClaudeRow;
    exports.definition = definition;
    exports.ClaudeNode = ClaudeNode;
    exports.ActivityTab = ActivityTab;
    exports.WrapButton = WrapButton;
    exports.WRAP_PROMPT = WRAP_PROMPT;
    exports.tabDefinition = tabDefinition;
    return module.exports;
  },
});

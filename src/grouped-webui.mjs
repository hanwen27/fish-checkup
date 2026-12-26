/** Navigation within one COO panel; all transport stays on the parent panel. */
let groupedPanelSerial = 0;
export function renderQaStrip(qa, { zh = true, title = '', subtitle = '', columns = 2, onNavigate = null, onNotice = null } = {}) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag); node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const dot = (status) => {
    const value = ['ok', 'warn', 'bad'].includes(status) ? status : 'unknown';
    const node = el('span', `sc-qa-dot sc-qa-dot-${value}`);
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', zh ? ({ ok: '本项未触发提醒', warn: '留意', bad: '需处理', unknown: '待确认' })[value] : value);
    return node;
  };
  const wrap = el('section', 'sc-qa-wrap');
  const status = qa?.status ?? ['bad', 'warn', 'unknown', 'ok'].find(value => qa?.items?.some(item => item.status === value));
  const tone = ['ok', 'warn', 'bad'].includes(status) ? status : 'unknown';
  wrap.classList.add(`sc-qa-wrap-${tone}`);
  const head = el('header', 'sc-qa-head');
  head.append(el('h3', 'sc-qa-title', title || (zh ? '运行健康 · 4 问快诊' : 'Operational health · Four quick questions')), dot(status));
  wrap.append(head);
  if (subtitle) wrap.append(el('p', 'sc-qa-subtitle', subtitle));
  if (qa?.headline) wrap.append(el('p', 'sc-qa-headline', qa.headline));
  const grid = el('div', `sc-qa-grid sc-qa-g${columns === 3 ? 3 : 2}`);
  for (const item of qa?.items ?? []) {
    const card = el('article', 'sc-qa-item');
    const copy = el('div', 'sc-qa-copy');
    const question = el('span', 'sc-qa-question');
    question.append(dot(item.status), el('span', 'sc-qa-question-text', item.question));
    copy.append(question, el('p', 'sc-qa-answer', item.answer), el('p', 'sc-qa-detail', item.detail));
    if (item.targetLabel && item.targetView) {
      const label = String(item.targetLabel);
      const go = el('button', 'sc-qa-go');
      go.type = 'button';
      go.append(el('span', 'sc-qa-go-text', label));
      if (!/→\s*$/.test(label)) {
        const arrow = el('span', 'sc-qa-go-arrow', ' →'); arrow.setAttribute('aria-hidden', 'true'); go.append(arrow);
      }
      go.addEventListener('click', () => {
        if (item.targetView !== 'deep-checkup') return onNavigate?.(item.targetView);
        const message = zh ? '想进一步排查，可以打开顶部「深度体检」页签。' : 'For a closer look, open the Deep checkup tab at the top.';
        if (onNotice) return onNotice(message, card);
        let notice = Array.from(copy.children).find(node => node.className === 'sc-qa-notice');
        if (!notice) { notice = el('p', 'sc-qa-notice'); notice.setAttribute('role', 'status'); copy.append(notice); }
        notice.textContent = message;
      });
      copy.append(go);
    }
    card.append(copy); grid.append(card);
  }
  wrap.append(grid); return wrap;
}

export function enhanceHardwarePanel(basePanel) {
  return { ...basePanel, async mount(ctx) {
    await basePanel.mount(ctx);
    if (ctx.signal?.aborted) return;
    const zh = String(ctx.language ?? 'zh').toLowerCase().startsWith('zh');
    let res;
    try { res = await ctx.invoke('operationalQa', [zh ? 'zh' : 'en']); }
    catch { return; }
    if (ctx.signal?.aborted || !res?.qa) return;
    const strip = renderQaStrip(res.qa, { zh, onNavigate(view) {
      if (['tokens', 'memory-coverage', 'context-fit'].includes(view)) return ctx.navigate?.(view);
    } });
    const findAnchor = (root, cls) => {
      if (String(root.className).split(/\s+/).includes(cls)) return root;
      for (const node of root.children ?? []) { const found = findAnchor(node, cls); if (found) return found; }
      return null;
    };
    const anchor = findAnchor(ctx.root, 'sc-hw-chart') || findAnchor(ctx.root, 'sc-hero');
    if (anchor?.parentNode) {
      const siblings = Array.from(anchor.parentNode.children);
      anchor.parentNode.insertBefore(strip, siblings[siblings.indexOf(anchor) + 1] ?? null);
    } else ctx.root.append(strip);
  } };
}

export function enhancePersonaPanel(basePanel, renderWatch) {
  return { ...basePanel, async mount(ctx) {
    await basePanel.mount(ctx);
    if (ctx.signal?.aborted || typeof renderWatch !== 'function') return;
    const zh = String(ctx.language ?? 'zh').toLowerCase().startsWith('zh');
    let res;
    try { res = await ctx.invoke('fishWatch', [zh ? 'zh' : 'en']); }
    catch { return; }
    if (ctx.signal?.aborted || !res?.ok || !res.watch) return;
    const block = renderWatch(res.watch, ctx);
    const findHero = (root) => {
      if (String(root.className).split(/\s+/).includes('sc-profile-hero')) return root;
      for (const node of root.children ?? []) { const found = findHero(node); if (found) return found; }
      return null;
    };
    const hero = findHero(ctx.root);
    if (hero?.parentNode) {
      const siblings = Array.from(hero.parentNode.children);
      hero.parentNode.insertBefore(block, siblings[siblings.indexOf(hero) + 1] ?? null);
    } else ctx.root.append(block);
  } };
}

export function renderGuideStrip({ groupKey, tips, activeKey, zh = true, badge = '', onNavigate = null, onToggle = null } = {}) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag); node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const storageKey = `sc-guide-open-${groupKey}`;
  const isHidden = () => {
    try { return globalThis.localStorage?.getItem(storageKey) !== '1'; } catch { return true; }
  };
  const setHidden = (val) => {
    try {
      if (val) globalThis.localStorage?.removeItem(storageKey);
      else globalThis.localStorage?.setItem(storageKey, '1');
    } catch {}
  };
  const strip = el('div', 'sc-guide-strip');
  strip.setAttribute('role', 'region');
  strip.setAttribute('aria-label', zh ? '当前页导览' : 'Current view guide');
  const badgeEl = el('span', 'sc-guide-badge', badge || (zh ? '导览' : 'Guide'));
  const msgEl = el('span', 'sc-guide-msg');
  const nextBtn = el('button', 'sc-guide-next');
  nextBtn.type = 'button';
  nextBtn.hidden = true;
  let nextTarget = null;
  nextBtn.addEventListener('click', () => { if (nextTarget) onNavigate?.(nextTarget); });
  const close = el('button', 'sc-guide-close', zh ? '收起' : 'Hide');
  close.type = 'button';
  close.setAttribute('aria-label', zh ? '收起导览' : 'Hide guide');
  const syncVisibility = (hidden) => {
    strip.hidden = hidden;
    onToggle?.(hidden);
  };
  const update = (key) => {
    const entry = tips?.[key];
    if (!entry) return;
    msgEl.textContent = entry.text || '';
    if (entry.nextKey && entry.nextLabel && onNavigate) {
      nextTarget = entry.nextKey;
      nextBtn.textContent = entry.nextLabel;
      nextBtn.hidden = false;
    } else {
      nextTarget = null;
      nextBtn.hidden = true;
    }
  };
  close.addEventListener('click', () => { setHidden(true); syncVisibility(true); });
  strip.append(badgeEl, msgEl, nextBtn, close);
  update(activeKey);
  syncVisibility(isHidden());
  return {
    el: strip,
    setActive(key) { update(key); },
    setMethodHidden(hidden) {
      strip.hidden = hidden || isHidden();
    },
    open() { setHidden(false); syncVisibility(false); },
  };
}

export function makeGroupedPanel(baseId, panels) {
  let remembered = baseId === 'persona' ? 'mental-checkup' : baseId;
  return { async mount(ctx) {
    if (ctx.signal?.aborted) return;
    const zh = String(ctx.language ?? 'zh').toLowerCase().startsWith('zh');
    // Coopanion binds ctx.invoke to one host panel for its entire lifetime.
    const location = ctx.root.ownerDocument?.defaultView?.location;
    const hostPath = ctx.pageId && `#/provider/${encodeURIComponent(ctx.pageId)}/`;
    const entry = baseId === 'persona' ? 'mental-checkup' : baseId;
    if (hostPath && location?.hash === `${hostPath}${baseId}?checkupView=${entry}`) remembered = entry;
    const el = (tag, className, text) => {
      const node = document.createElement(tag); node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const id = `sc-group-${++groupedPanelSerial}`;
    const shell = el('section', 'sc-panel sc-group-shell');
    const toolbar = el('div', 'sc-group-toolbar');
    const tabs = el('nav', 'sc-group-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', baseId === 'persona' ? (zh ? '心理健康检查项' : 'Wellbeing views') : (zh ? '运行健康检查项' : 'Operational health views'));
    const content = el('div', 'sc-group-content'); content.id = `${id}-content`;
    const help = el('button', 'sc-deep-button sc-group-help', zh ? '方法说明' : 'Method');
    help.type = 'button'; help.id = `${id}-help`; help.setAttribute('aria-controls', content.id);
    const guideBtn = el('button', 'sc-deep-button sc-guide-reopen', zh ? '导览' : 'Guide');
    guideBtn.type = 'button';
    const buttons = new Map();
    const tabEntries = baseId === 'hardware'
      ? [['hardware', zh ? '总览' : 'Overview'], ['tokens', zh ? 'Token 消耗' : 'Token usage'], ['memory-coverage', zh ? '记忆状态' : 'Memory status'], ['context-fit', zh ? '上下文适配' : 'Context fit']]
      : baseId === 'persona'
        ? [['mental-checkup', zh ? '心理体检' : 'Mental checkup'], ['persona', zh ? '画像与观察' : 'Profile & watch']]
        : null;
    const guideTips = baseId === 'hardware'
      ? {
          hardware: { text: zh ? '先看上方总分与 4 问快诊。遇到报错、延迟或用量变化，可点开对应卡片查看依据。' : 'Start with the score and 4-question check; follow card links for deeper details.' },
      tokens: { text: zh ? '查看近期 Token 用量与缓存命中率，留意未上报的部分。' : 'Review recent token usage, cache hits and gaps in reporting.' },
          'memory-coverage': { text: zh ? '查看记忆插件的检索命中、读写覆盖和失效情况，排查“记不住事”的原因。' : 'Inspect memory plugin retrieval hits and coverage to diagnose recall gaps.' },
          'context-fit': { text: zh ? '对照历史消息体积与模型上下文上限，看提示词和对话有没有挤爆窗口。' : 'Compare historical message volume against the model window for headroom.' },
        }
      : baseId === 'persona'
        ? {
            'mental-checkup': {
              text: zh ? '本地初筛不调用模型。查看人设约束、笔记中的压力线索和提示词占窗估算。' : 'Local checks use no model calls. Review rules, signs of strain in notes and estimated prompt load.',
              nextKey: 'persona',
              nextLabel: zh ? '去看画像与观察 →' : 'View profile & watch →',
            },
            persona: {
              text: zh ? '从本地记录查看性格卡、近期情绪、活跃时段和常用表达。各项统计时段见卡片。' : 'Explore the profile, mood, activity hours and frequent phrases. Each card shows its own time range.',
              nextKey: 'mental-checkup',
              nextLabel: zh ? '← 回到心理体检' : '← Back to mental checkup',
            },
          }
        : null;
    const toolbarSlot = !tabEntries ? el('div', 'sc-group-slot') : null;
    if (tabEntries) {
      for (const [key, label] of tabEntries) {
        const button = el('button', 'sc-group-tab', label); button.type = 'button';
        button.id = `${id}-${key}`; button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', content.id); button.dataset.view = key;
        button.addEventListener('click', () => select(key), { signal: ctx.signal });
        buttons.set(key, button); tabs.append(button);
      }
      toolbar.append(tabs);
    } else if (toolbarSlot) {
      toolbar.append(toolbarSlot);
    }
    const actions = el('div', 'sc-group-actions');
    actions.append(guideBtn, help);
    toolbar.append(actions);
    const guide = guideTips ? renderGuideStrip({
      groupKey: baseId,
      tips: guideTips,
      activeKey: remembered,
      zh,
      onNavigate: (key) => select(key),
      onToggle: (hidden) => { guideBtn.hidden = !hidden; },
    }) : null;
    if (!guide) guideBtn.hidden = true;
    else guideBtn.addEventListener('click', () => guide.open(), { signal: ctx.signal });
    shell.append(toolbar);
    if (guide) shell.append(guide.el);
    shell.append(content); ctx.root.append(shell);
    let current = remembered, child;
    ctx.signal?.addEventListener('abort', () => child?.abort(), { once: true });
    help.addEventListener('click', () => select(current === 'method' ? remembered : 'method'), { signal: ctx.signal });
    async function select(key) {
      if (ctx.signal?.aborted || !panels[key]) return;
      child?.abort(); child = new AbortController();
      const signal = child.signal; current = key;
      if (key !== 'method') remembered = key;
      const isHelp = key === 'method'; tabs.hidden = isHelp;
      if (toolbarSlot) toolbarSlot.hidden = isHelp;
      if (!isHelp && toolbarSlot && key !== 'deep-checkup') toolbarSlot.replaceChildren();
      guide?.setMethodHidden(isHelp);
      if (!isHelp) guide?.setActive(key);
      help.textContent = isHelp ? (zh ? '返回体检' : 'Back to checkup') : (zh ? '方法说明' : 'Method');
      help.setAttribute('aria-pressed', String(isHelp));
      for (const [view, button] of buttons) button.setAttribute('aria-selected', String(view === key));
      const mountRoot = el('div', 'sc-group-body');
      if (tabEntries || isHelp) {
        mountRoot.setAttribute('role', 'tabpanel');
        const btn = buttons.get(key);
        if (isHelp) mountRoot.setAttribute('aria-labelledby', help.id);
        else if (btn) mountRoot.setAttribute('aria-labelledby', btn.id);
        else mountRoot.setAttribute('aria-label', zh ? '运行健康详情' : 'Operational health details');
      }
      content.replaceChildren(mountRoot);
      const childCtx = {
        ...ctx, root: mountRoot, signal, toolbarSlot, toolbarActions: actions, helpButton: help,
        navigate(view) {
          if (signal.aborted) return;
          if (baseId !== 'deep-checkup' || !['hardware', 'mental-checkup'].includes(view)) return select(view);
          const target = view === 'hardware' ? 'hardware' : 'persona';
          if (hostPath && location) {
            location.hash = `${hostPath}${target}?checkupView=${view}`;
            return;
          }
          const label = target === 'hardware' ? (zh ? '运行健康' : 'Operational health') : (zh ? '心理健康' : 'Wellbeing');
          const message = zh ? `请从顶部打开「${label}」页签。` : `Open the ${label} tab at the top.`;
          if (ctx.ui?.toast) ctx.ui.toast(message);
          else {
            const notice = el('p', 'sc-prose', message);
            notice.setAttribute('role', 'status');
            mountRoot.prepend(notice);
          }
        },
        async invoke(method, args = []) {
          if (isHelp) method = ({ report: 'methodReport', text: 'methodText', refresh: 'methodRefresh' })[method] ?? method;
          return ctx.invoke(method, args);
        },
        interval(fn, ms) {
          const timer = setInterval(() => { if (!signal.aborted) fn(); }, ms);
          signal.addEventListener('abort', () => clearInterval(timer), { once: true }); return timer;
        },
        timeout(fn, ms) {
          const timer = setTimeout(() => { if (!signal.aborted) fn(); }, ms);
          signal.addEventListener('abort', () => clearTimeout(timer), { once: true }); return timer;
        }
      };
      try { await panels[key].mount(childCtx); }
      catch { if (!signal.aborted) mountRoot.replaceChildren(el('p', 'sc-prose', zh ? '页面暂时无法加载，请刷新后重试。' : 'Unable to load this view. Please refresh.')); }
    }
    await select(current);
  } };
}

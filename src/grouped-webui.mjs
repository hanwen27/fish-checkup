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
    node.setAttribute('aria-label', zh ? ({ ok: '正常', warn: '留意', bad: '需处理', unknown: '待确认' })[value] : value);
    return node;
  };
  const wrap = el('section', 'sc-qa-wrap');
  const status = qa?.status ?? ['bad', 'warn', 'ok', 'unknown'].find(value => qa?.items?.some(item => item.status === value));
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
    const findHero = (root) => {
      if (String(root.className).split(/\s+/).includes('sc-hero')) return root;
      for (const node of root.children ?? []) { const found = findHero(node); if (found) return found; }
      return null;
    };
    const hero = findHero(ctx.root);
    if (hero?.parentNode) {
      const siblings = Array.from(hero.parentNode.children);
      hero.parentNode.insertBefore(strip, siblings[siblings.indexOf(hero) + 1] ?? null);
    } else ctx.root.append(strip);
  } };
}

export function makeGroupedPanel(baseId, panels) {
  let remembered = baseId === 'persona' ? 'mental-checkup' : baseId;
  return { async mount(ctx) {
    if (ctx.signal?.aborted) return;
    const zh = String(ctx.language ?? 'zh').toLowerCase().startsWith('zh');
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
    const buttons = new Map();
    const tabEntries = baseId === 'hardware'
      ? [['hardware', zh ? '总览' : 'Overview'], ['tokens', zh ? 'Token 消耗' : 'Token usage'], ['memory-coverage', zh ? '记忆状态' : 'Memory status'], ['context-fit', zh ? '上下文适配' : 'Context fit']]
      : baseId === 'persona'
        ? [['mental-checkup', zh ? '心理体检' : 'Mental checkup'], ['persona', zh ? '性格侧写' : 'Persona profile']]
        : null;
    if (tabEntries) {
      for (const [key, label] of tabEntries) {
        const button = el('button', 'sc-group-tab', label); button.type = 'button';
        button.id = `${id}-${key}`; button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', content.id); button.dataset.view = key;
        button.addEventListener('click', () => select(key), { signal: ctx.signal });
        buttons.set(key, button); tabs.append(button);
      }
      toolbar.append(tabs);
    }
    toolbar.append(help); shell.append(toolbar, content); ctx.root.append(shell);
    let current = remembered, child;
    ctx.signal?.addEventListener('abort', () => child?.abort(), { once: true });
    help.addEventListener('click', () => select(current === 'method' ? remembered : 'method'), { signal: ctx.signal });
    async function select(key) {
      if (ctx.signal?.aborted || !panels[key]) return;
      child?.abort(); child = new AbortController();
      const signal = child.signal; current = key;
      if (key !== 'method') remembered = key;
      const isHelp = key === 'method'; tabs.hidden = isHelp;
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
        ...ctx, root: mountRoot, signal,
        navigate(view) { return select(view); },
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

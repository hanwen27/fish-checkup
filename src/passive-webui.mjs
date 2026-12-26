import { assessContextFit } from './context-fit.mjs';

/** Local aggregate diagnostics; no external assets, unsafe HTML, model calls or raw logs. */
export function makePassivePanel(view) {
  return { async mount(ctx) {
    const titles = { tokens: 'Token 消耗', memory: '记忆状态', context: '上下文适配' };
    const el = (tag, className = '', text) => { const n = document.createElement(tag); n.className = className; if (text !== undefined) n.textContent = String(text); return n; };
    const format = (n) => Number.isFinite(n) ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(n) : '未知';
    const formatTokenCompact = (n) => !Number.isFinite(n) ? '未知' : n < 1000 ? format(n) : n < 1000000 ? `${(n / 1000).toFixed(1)}K` : `${(n / 1000000).toFixed(1)}M`;
    const token = (n) => ({ text: formatTokenCompact(n), title: Number.isFinite(n) ? String(n) : null });
    const percent = (n) => Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : '未知';
    // Sub-1% rates must not collapse into a fake "0.0%"; keep one meaningful decimal.
    const rate = (n) => {
      if (!Number.isFinite(n)) return '未知';
      const p = n * 100;
      if (p > 0 && p < 1) return `${p.toFixed(2).replace(/0$/, '')}%`;
      return `${p.toFixed(1)}%`;
    };
    const root = el('div', 'sc-deep-root sc-pass-root'); ctx.root.append(root);
    const body = el('div');
    const head = el('header', 'sc-pass-head'); const lead = el('div'); lead.append(el('h2', '', titles[view]), el('p', '', '日常被动诊断 · 本地只读 · 不额外调用模型'));
    const actions = el('div', 'sc-pass-actions'); head.append(lead, actions);
    root.append(body, head); let data = null, busy = false, notice = '';
    const button = (text, fn) => { const b = el('button', 'sc-deep-button', text); b.type = 'button'; b.addEventListener('click', fn, { signal: ctx.signal }); return b; };
    const box = (text, warn = false) => el('p', `sc-deep-callout${warn ? ' sc-deep-callout-warn' : ''}`, text);
    const card = (title, content, help = '') => { const n = el('section', 'sc-deep-card'); n.append(el('h3', '', title)); if (help) n.append(el('p', 'sc-pass-muted', help)); n.append(content); return n; };
    const tile = (name, value, help = '') => { const n = el('div', 'sc-deep-fact'); const b = el('b', '', value?.text ?? value); if (value?.title) b.title = value.title; n.append(el('span', '', name), b); if (help) n.append(el('small', '', help)); return n; };
    const tiles = (...nodes) => { const grid = el('div', 'sc-pass-grid'); grid.append(...nodes); return grid; };
    const list = (rows) => { const n = el('ul', 'sc-pass-notes'); for (const text of rows) n.append(el('li', '', text)); return n; };
    const details = (title, lines) => { const n = el('details', 'sc-deep-card'); n.append(el('summary', '', title), list(lines)); return n; };
    const table = (headers, rows) => {
      const wrap = el('div', 'sc-pass-table-wrap'); const t = el('table', 'sc-pass-table'); const h = el('tr');
      for (const text of headers) { const n = el('th', '', text); n.setAttribute('scope', 'col'); h.append(n); }
      const thead = el('thead'); thead.append(h); t.append(thead); const tbody = el('tbody');
      if (!rows.length) { const tr = el('tr'); const td = el('td', 'sc-pass-muted', '暂无可用记录'); td.setAttribute('colspan', String(headers.length)); tr.append(td); tbody.append(tr); }
      for (const row of rows) { const tr = el('tr'); for (const value of row) { const td = el('td'); if (value && typeof value !== 'string' && typeof value !== 'number') td.append(value); else td.textContent = String(value); tr.append(td); } tbody.append(tr); }
      t.append(tbody); wrap.append(t); return wrap;
    };
    const bars = (rows, key = 'knownTotal') => {
      const n = el('div', 'sc-pass-bars'); const max = Math.max(1, ...rows.map((r) => r[key] ?? 0));
      if (!rows.length) return box('没有可用时段记录；缺少日志不代表消耗为零。');
      for (const row of rows) { const line = el('div', 'sc-pass-bar-row'); line.append(el('span', '', row.name)); const track = el('div', 'sc-pass-track'); const fill = el('div', 'sc-pass-fill'); fill.style.width = `${Math.max(0, row[key] ?? 0) / max * 100}%`; track.append(fill); const value = el('span', '', `${formatTokenCompact(row[key])} · ${format(row.requests)} 条`); if (Number.isFinite(row[key])) value.title = String(row[key]); line.append(track, value); n.append(line); }
      return n;
    };
    function renderTokens() {
      const u = data.usage, a = data.activity;
      const tokOk = u.state === 'ready' && u.complete === u.requests && u.requests > 0;
      const estimated = u.estimatedRecords > 0;
      const todayHigh = (u.todayComparisons ?? []).filter(r => r.state === 'higher');
      const tokTone = todayHigh.length ? 'warn' : !u.requests || (estimated && tokOk) ? 'unknown' : tokOk ? 'ok' : 'warn';
      const tokBadge = todayHigh.length ? '今日用量偏高' : !u.requests ? '暂无样本' : !tokOk ? '部分缺报' : estimated ? '含估算' : '计量完整';
      const tokHero = el('section', `sc-ctx-hero sc-ctx-hero-${tokTone}`);
      const tokTop = el('div', 'sc-ctx-hero-top');
      const tokTitle = el('div', 'sc-ctx-hero-title');
      tokTitle.append(
        el('span', `sc-pass-pill sc-pass-pill-${tokTone === 'ok' ? 'ok' : tokTone === 'warn' ? 'warn' : 'muted'}`, tokBadge),
        el('h3', '', `Token 消耗总览${Number.isFinite(data.sampleDays) ? ` · 近 ${data.sampleDays} 天` : ''}`),
      );
      const tokFig = el('div', 'sc-ctx-hero-figure');
      const totalTok = u.inputKnown + u.outputKnown ? token(u.knownTotal) : { text: '未知', title: null };
      const tokFigVal = el('strong', '', totalTok.text);
      if (totalTok.title) tokFigVal.title = totalTok.title;
      tokFig.append(
        tokFigVal,
        el('small', '', `${estimated ? '参考合计，含估算' : '已知合计'}（${format(u.complete)}/${format(u.requests)} 条有输入和输出）`),
      );
      tokTop.append(tokTitle, tokFig);
      const tokChips = el('div', 'sc-mem-chips');
      const cacheTone = !Number.isFinite(u.cacheRate) || u.cacheKnown < u.cacheSampleMin ? '' : u.cacheRate >= 0.6 ? ' sc-chip-ok' : ' sc-chip-warn';
      tokChips.append(
        el('span', 'sc-deep-chip sc-chip-cool', `输入 ${u.inputKnown ? token(u.input).text : '未知'}`),
        el('span', 'sc-deep-chip sc-chip-ok', `输出 ${u.outputKnown ? token(u.output).text : '未知'}`),
        el('span', `sc-deep-chip${cacheTone}`, `配对缓存命中 ${percent(u.cacheRate)}`),
        el('span', 'sc-deep-chip', `用量记录 ${format(u.requests)} 条`),
      );
      tokHero.append(tokTop, tokChips, el('p', 'sc-ctx-hero-desc', u.summary));
      body.append(tokHero);
      if (todayHigh.length) {
        const rows = todayHigh.map(r => [r.name, format(r.samples), format(r.average), format(r.baseline), r.ratio.toFixed(2) + ' 倍']);
        body.append(card('今日临时观察', table(['模型与角色', '今日样本', '单次均量', '历史参考', '倍数'], rows),
          '按本机部署时区，以至少 3 个历史日期的单次均量中位数作参考。每日至少 5 笔完整实测，今日尚未结束。'));
      }
      const charts = el('div', 'sc-pass-columns'); charts.append(card('每天什么时候用得多', bars(u.days), '按部署时区分日；只绘制有记录的日期，未记录日期不补零。'), card('一天中的高耗时段', bars(u.hours.slice(0, 8)), `按 ${u.timezone} 聚合各天同一小时；这是峰值分布，不直接判异常。`));
      const detailDrawer = el('details', 'sc-deep-card sc-ctx-drawer');
      detailDrawer.append(el('summary', '', '查看明细指标（输入／输出／缓存／失败量）'));
      const detailBody = el('div', 'sc-ctx-drawer-body');
      detailBody.append(tiles(tile('输入量', u.inputKnown ? token(u.input) : '未知', `${u.inputKnown}/${u.requests} 条有记录`),
        tile('输出量', u.outputKnown ? token(u.output) : '未知', `${u.outputKnown}/${u.requests} 条有记录`),
        tile(estimated ? '参考合计，含估算' : '已知合计', u.inputKnown + u.outputKnown ? token(u.knownTotal) : '未知', '输入与输出之和，缺报部分未计入'),
        tile('用量记录', format(u.requests), estimated ? `含 ${format(u.estimatedRecords)} 条估算记录` : `完整计量 ${format(u.complete)} 条`),
        tile('配对样本缓存命中', percent(u.cacheRate), `${u.cacheKnown}/${u.requests} 条可计算；缓存包含在输入中`),
        tile('失败／取消／丢弃的记录量', u.requests ? token(u.failedKnown) : '未知',
          u.failedIncomplete ? `${format(u.failedIncomplete)} 条计量不完整，仅合计已记录部分` : '已计入总量')));
      detailBody.append(card('缓存与输出计量', tiles(
        tile('配对样本缓存输入', u.cacheKnown ? token(u.cached) : '未知', '已包含在输入量中'),
        tile('配对样本未缓存输入', token(u.uncachedPaired), '仅输入与缓存都回报的样本'),
        tile('已知推理 Token', u.reasoningKnown ? token(u.reasoning) : '未知', '通常属于输出，不重复加总'),
      )));
      detailDrawer.append(detailBody);
      const fallbackLabels = {
        qqbot: 'QQ 群聊', terrarium: '生态缸', ego: 'Ego 浏览器', socialmedia: '小鲸鱼爱冲浪',
        'self-checkup': '体检报告', parlor: '客厅', starpost: '星邮', feast: '鱼的每一天',
        fishtools: '鱼脑', eat: '吃饭', imggen: '生图工作室', fishdaily: '肥鱼和你的日常',
        shop: '鱼宝商城', fun: '娱乐时间', map: '鱼的小世界', clawbot: '微信小龙虾',
        learn: '学习', webanswer: '联网问答', 'gpt-sovits': 'GPTSovits 语音',
        'bilibili-video': 'B 站视频', 'Persona／归属未上报': '主对话 / 未归属',
      };
      const labelMap = { ...fallbackLabels, ...(data.pluginLabels ?? {}) };
      const plugins = new Map();
      for (const r of a.rows) plugins.set(r.id, { id: r.id, calls: r.calls, replyChars: r.charsKnown ? r.chars : 0, reported: null });
      for (const r of u.worldReported) {
        const id = String(r.name); const row = plugins.get(id) ?? { id, calls: a.state === 'ready' && !a.limited && !a.omittedGroups && !a.unreadable && !a.bad && !a.invalidTime ? 0 : null, replyChars: 0, reported: null };
        row.reported = r.knownTotal; row.requests = r.requests;
        row.estimated = r.estimatedRecords > 0; plugins.set(id, row);
      }
      const ranking = [...plugins.values()].map((r) => {
        const display = labelMap[r.id] ?? '';
        return { ...r, display, amount: r.reported ?? Math.round(r.replyChars / 2),
          kind: r.reported === null ? '估算' : r.estimated ? '含估算' : '实报' };
      }).sort((x, y) => y.amount - x.amount);
      const totalPlugin = ranking.reduce((sum, r) => sum + r.amount, 0);
      const maxPlugin = Math.max(1, ...ranking.map((r) => r.amount));
      const palette = ['var(--sc-pass-series-1)', 'var(--sc-pass-series-2)', 'var(--sc-pass-series-3)', 'var(--sc-pass-series-4)', 'var(--sc-pass-series-5)', 'var(--sc-pass-series-6)', 'var(--sc-pass-series-7)'];
      const pluginBody = el('div', 'sc-pass-plugin-wrap');
      if (totalPlugin > 0) {
        const topN = ranking.slice(0, 6);
        const restAmount = ranking.slice(6).reduce((s, r) => s + r.amount, 0);
        const slices = topN.map((r, i) => ({ name: r.display || r.id, amount: r.amount, color: palette[i % palette.length] }));
        if (restAmount > 0) slices.push({ name: `其他 (${ranking.length - 6} 项)`, amount: restAmount, color: palette[6] });
        let acc = 0;
        const stops = slices.map((s) => {
          const start = (acc / totalPlugin) * 100; acc += s.amount; const end = (acc / totalPlugin) * 100;
          return `${s.color} ${start.toFixed(2)}% ${end.toFixed(2)}%`;
        });
        const pieWrap = el('div', 'sc-pass-pie-wrap');
        const donut = el('div', 'sc-pass-donut');
        donut.style.background = `conic-gradient(${stops.join(', ')})`;
        const hole = el('div', 'sc-pass-donut-hole');
        hole.append(el('strong', '', formatTokenCompact(totalPlugin)), el('span', '', '插件估算总计'));
        donut.append(hole);
        const legend = el('div', 'sc-pass-legend');
        for (const s of slices) {
          const item = el('div', 'sc-pass-legend-item');
          const dot = el('i', 'sc-pass-legend-dot'); dot.style.background = s.color;
          const pct = `${((s.amount / totalPlugin) * 100).toFixed(1)}%`;
          item.append(dot, el('span', 'sc-pass-legend-name', s.name), el('strong', 'sc-pass-legend-pct', pct), el('span', 'sc-pass-legend-val', formatTokenCompact(s.amount)));
          legend.append(item);
        }
        pieWrap.append(donut, legend);
        pluginBody.append(pieWrap);
      }
      const pluginRows = ranking.map((r, i) => {
        const name = el('div', 'sc-pass-plugin-name');
        if (r.display && r.display !== r.id) name.append(el('strong', '', r.display), el('small', '', r.id));
        else name.append(el('strong', '', r.id));
        const bar = el('div', 'sc-pass-track'); const fill = el('div', 'sc-pass-fill');
        fill.style.width = `${r.amount / maxPlugin * 100}%`;
        if (i < 6) fill.style.background = palette[i];
        bar.append(fill);
        const pctText = totalPlugin > 0 ? ` · ${((r.amount / totalPlugin) * 100).toFixed(1)}%` : '';
        const amount = el('span', '', `${formatTokenCompact(r.amount)} ${r.kind}${pctText}`); amount.title = String(r.amount);
        return [name, bar, amount, (r.calls === null ? '工具调用未知' : format(r.calls) + ' 次工具') + (r.requests ? ' · ' + format(r.requests) + ' 次模型请求' : '')];
      });
      pluginBody.append(table(['插件', '消耗占比', '消耗量', '调用次数'], pluginRows));
      const toolCoverage = a.state !== 'ready' ? '暂无可读的工具日志。'
        : (Number.isFinite(a.totalCalls) ? '工具调用 ' + format(a.totalCalls) + ' 次。' : '')
          + (Number.isFinite(a.hostFailures) ? `宿主标记 ${format(a.hostFailures)} 次调用失败，另有回执报告失败 ${format(a.resultFailures)} 次。后者可能是被查询的动作失败。截断回执 ${format(a.truncatedReceipts)} 条，截断内容和自由文本不参与判断。` : '')
          + (a.limited || a.unreadable || a.bad || a.invalidTime ? '工具日志读取不完整，以下为已知样本。' : '')
          + (a.omittedGroups ? `仅列出 100 组，优先保留失败信号占比高的组，另有 ${format(a.omittedGroups)} 组未显示。` : '');
      if (toolCoverage) body.append(box(toolCoverage, !!(a.limited || a.unreadable || a.bad || a.invalidTime || a.omittedGroups)));
      const flaggedTools = a.rows.filter(r => r.failures > 0 && Number.isFinite(r.hostFailures));
      if (flaggedTools.length) {
        const drawer = el('details', 'sc-deep-card');
        drawer.append(el('summary', '', '查看工具失败来源'), table(['插件', '调用次数', '宿主标记失败', '回执报告失败'],
          flaggedTools.map(r => [labelMap[r.id] || r.id, format(r.calls), format(r.hostFailures), format(r.resultFailures)])));
        body.append(drawer);
      }
      body.append(card('各插件消耗排行', pluginBody, '优先使用插件独立用量记录，缺少记录时按工具回执长度估算。排行仅供参考，无法据此分摊账单。'));
      body.append(charts, detailDrawer);
      body.append(details('数据覆盖与口径', [u.limits, `usage 来源：${u.state}；采样截断：${u.source.limited ? '是' : '否'}；坏行 ${u.source.bad}；无效时间 ${u.source.invalidTime}；明确 ID 去重 ${u.source.duplicates}。`, `工具活动来源：${a.state}；扫描 ${a.files} 份日志；采样上限触发：${a.limited ? '是' : '否'}；不可读 ${a.unreadable ?? 0} 份；坏行 ${a.bad ?? 0}。`, '用量日志最多读取末尾 8 MiB／20,000 行；工具日志最多 512 个运行目录，每份末尾 4 MiB 或 10,000 行，合计 64 MiB 或 256,000 行。达到上限时只代表窗口内样本。', '没有来源分块、可靠分词与请求关联证据时，不显示精确插件 Token 榜、前缀 Token 或记忆注入 Token。']));
    }
    function renderMemory() {
      const m = data.memory;
      const ov = m.overview ?? {};
      const pluginRows = m.rows.filter((r) => r.id !== 'workspace-storage');
      const enabledCount = pluginRows.filter((r) => r.enabled === true).length;
      const wsRow = m.rows.find((r) => r.id === 'workspace-storage');
      const wsOk = wsRow?.status === 'observed';
      const fileLabel = wsRow?.badge ?? (wsOk && m.workspace?.files > 0 ? '抽查可读' : '待核验');
      const tone = ov.tone ?? 'muted';
      const pill = (text, tone = 'muted') => el('span', `sc-pass-pill sc-pass-pill-${tone}`, text);

      // 1. 顶部结论 Hero 卡（一眼看懂记忆健康、主力方案、活跃度）
      const hero = el('section', `sc-mem-hero sc-mem-hero-${tone}`);
      const heroTop = el('div', 'sc-mem-hero-top');
      const heroTitle = el('div', 'sc-mem-hero-title');
      heroTitle.append(
        pill(ov.badge ?? fileLabel, tone),
        el('h3', '', ov.modeLabel ?? 'Coo 原生工作区记忆'),
      );
      const refresh = button('刷新清单', async () => {
        if (busy) return; busy = true; refresh.disabled = true;
        try { const result = await ctx.invoke('passiveInventory', []); notice = result.ok ? '已刷新本机宿主插件清单。' : '当前宿主未提供可用清单接口，安装与使用情况保持未知。'; ctx.ui?.toast?.(notice, 'plain'); await load(false); }
        catch { notice = '读取清单失败；不据此判断插件未安装。'; render(); }
        finally { busy = false; refresh.disabled = false; }
      });
      heroTop.append(heroTitle, refresh);
      const heroDesc = el('p', 'sc-mem-hero-desc', ov.headline ?? m.summary);
      const heroChips = el('div', 'sc-mem-chips');
      heroChips.append(
        el('span', 'sc-deep-chip', m.inventoryState === 'ready' ? `已扫描 ${ov.totalExtensions ?? 0} 个扩展` : m.inventoryState === 'partial' ? '清单或启用状态不完整' : '宿主清单未读取'),
        el('span', 'sc-deep-chip', m.inventoryState === 'ready' ? `记忆插件 ${enabledCount} 启用 / ${pluginRows.length} 已装` : '记忆插件状态未知'),
        el('span', 'sc-deep-chip', `本地文件 · ${fileLabel}`),
      );
      hero.append(heroTop, heroDesc, heroChips);
      body.append(hero);

      if (data.toolHealth && ['no-tool-calls', 'high-failure-rate'].includes(data.toolHealth.status)) {
        body.append(box(data.toolHealth.message, true));
      }

      // 2. 记忆来源精致卡片墙 + 指标放后面，主次分明
      const wall = el('div', 'sc-mem-wall');
      for (const r of m.rows) {
        const isNative = r.id === 'workspace-storage';
        const isActive = isNative ? wsOk : r.enabled === true;
        const itemCard = el('article', `sc-mem-card ${isActive ? 'sc-mem-card-active' : 'sc-mem-card-idle'}`);
        const head = el('div', 'sc-mem-card-head');
        const nameWrap = el('div', 'sc-mem-card-name');
        nameWrap.append(
          el('strong', '', r.name),
          ...(r.version ? [el('small', '', `v${r.version}`)] : [el('small', '', '内置原生')]),
        );
        const badges = el('div', 'sc-mem-card-badges');
        badges.append(
          r.status === 'load-failed' ? pill('加载失败', 'warn')
            : pill(isNative ? fileLabel : (r.enabled === true ? '已启用' : r.enabled === false ? '已装未启用' : '状态未知'), isActive ? 'ok' : 'muted'),
        );
        head.append(nameWrap, badges);
        const statLine = el('div', 'sc-mem-card-stat');
        if (isNative) {
          statLine.append(el('span', '', wsRow?.evidence ?? '工作区目录'), el('span', 'sc-mem-stat-tag', '只读核验'));
        } else {
          statLine.append(
            el('span', '', !Number.isFinite(r.calls) ? '日志覆盖不足，调用次数未知' : r.calls > 0 ? `近 ${data.sampleDays} 天调用 ${format(r.calls)} 次${r.failures ? ` · 失败信号 ${r.failures} 条` : ''}` : '近窗口暂无工具调用'),
            ...(r.medianMs ? [el('span', 'sc-mem-stat-tag', `中位 ${format(Math.round(r.medianMs))} ms`)] : []),
          );
        }
        itemCard.append(head, statLine, el('p', 'sc-mem-card-desc', r.detail));
        wall.append(itemCard);
      }
      body.append(card('记忆来源与近期活跃', wall, '只展示本地原生存储与已识别的记忆类扩展，不含无关插件。'));
      const kpiGrid = el('div', 'sc-pass-grid sc-mem-kpi-grid');
      kpiGrid.append(
        tile('本地原生记忆', fileLabel, wsRow?.evidence ?? '工作区记忆目录'),
        tile('已启用记忆插件', m.inventoryState === 'ready' ? `${enabledCount} 个` : '未知', m.inventoryState === 'ready' ? (enabledCount > 0 ? (ov.enabledNames ?? []).join('、') : '未识别到启用的记忆插件') : '宿主清单未读取，安装状态未知'),
        tile('近窗口插件调用', enabledCount > 0 && Number.isFinite(ov.pluginCalls) ? `${ov.pluginCallsPartial ? '至少 ' : ''}${format(ov.pluginCalls)} 次` : '未知', ov.pluginFailures > 0 ? `其中 ${ov.pluginFailures} 条有失败信号` : ov.pluginCallsPartial ? '清单或日志覆盖不足' : '仅统计已启用记忆插件的工具调用'),
        tile('近窗口对话交接', Number.isFinite(ov.handoffsCount) ? `${format(ov.handoffsCount)} 次` : '未知', '长对话换页留下的交接笔记数'),
      );
      body.append(kpiGrid);

      if (data.prefixWeight?.ok) {
        const pw = data.prefixWeight;
        const pwWrap = el('div', 'sc-pass-bars');
        for (const item of pw.items ?? []) {
          const line = el('div', 'sc-pass-bar-row');
          line.append(el('span', '', item.label));
          const track = el('div', 'sc-pass-track');
          const fill = el('div', 'sc-pass-fill');
          fill.style.width = `${Math.max(0, Math.min(100, item.pct ?? 0))}%`;
          track.append(fill);
          const val = el('span', '', `${formatTokenCompact(item.estTokens)} tok · ${item.pct}%`);
          line.append(track, val);
          pwWrap.append(line);
        }
        body.append(card(`常驻前缀体量估算 · ${formatTokenCompact(pw.totalEstTokens)} tok（${pw.levelLabel ?? ''}）`, pwWrap, '纯本地只读估算，助你一眼看清系统提示与记忆各板块占比；细节排查请看「心理健康 → 心理体检」。'));
      }

      if (m.telemetry) {
        const t = m.telemetry;
        const triggerTiles = [];
        if (t.triggers) {
          const tool = t.triggers.tool ?? {};
          const auto = t.triggers.privateAuto ?? {};
          const hitsKnown = tool.hitSamples ?? tool.total;
          const injectionsKnown = auto.injectedSamples ?? auto.total;
          const autoRate = injectionsKnown > 0 && Number.isFinite(auto.injected) ? auto.injected / injectionsKnown : null;
          triggerTiles.push(
            tile('主动检索命中', hitsKnown > 0 && Number.isFinite(tool.hits) ? `${format(tool.hits)} / ${format(hitsKnown)}` : '未知',
              `命中率 ${rate(tool.hitRate)} · 有结果 ${format(hitsKnown)} / ${format(tool.total)} 条`),
            tile('私聊/自动实注入', injectionsKnown > 0 && Number.isFinite(auto.injected) ? `${format(auto.injected)} 次` : '未知',
              `实注入率 ${rate(autoRate)} · 有标记 ${format(injectionsKnown)} / ${format(auto.total)} 条`),
          );
        }
        body.append(card(t.name, tiles(
          tile('条目样本', format(t.count)),
          tile('检索次数', format(t.retrievals)),
          tile('返回候选的比例', rate(t.hitRate), `有效结果 ${format(t.hitSamples ?? t.retrievals)} 条`),
          tile('标注为已注入的比例', rate(t.injectedRate), `有效标记 ${format(t.injectedSamples ?? t.retrievals)} 条`),
          tile('平均检索耗时', t.avgMs === null ? '未知' : `${format(t.avgMs)} ms`),
          ...triggerTiles,
        ), t.detail));
      }
      body.append(details('观测口径与隐私说明', [...m.limitations, '文件可读不代表已写入或已召回。分项日志仅用主动检索判断命中率，群聊自动扫描不参与。旧版日志未区分来源时仅展示综合判断。']));
    }
    function renderContext() {
      const c = data.context;
      const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
      const configured = isNum(c.configured) && c.configured > 0 ? c.configured : null;
      const window = isNum(c.modelWindow) && c.modelWindow > 0 ? c.modelWindow : null;
      const medianInput = isNum(c.estimatedMedianInput) ? c.estimatedMedianInput : null;
      const p90Input = isNum(c.p90Input) ? c.p90Input : null;
      const hasSamples = (c.inputSamples ?? 0) > 0 && p90Input !== null;
      const { status: tone, exceeds, tightHeadroom, nearRatio, frequentNear, enough, p90OverTarget } = assessContextFit(c);
      const targetRatio = configured !== null && window !== null ? configured / window : null;
      const p90Ratio = c.p90ToWindow ?? (window !== null && p90Input !== null ? p90Input / window : null);
      const pctText = (r) => isNum(r) ? `${Math.round(r * 100)}%` : '--';
      const safeTarget = window !== null ? formatTokenCompact(Math.round(window * 0.9)) : null;

      // ---- 1. Hero conclusion card -------------------------------------------------
      let badge, conclusion;
      if (exceeds) {
        badge = '配置超窗';
        conclusion = `配置目标 ${formatTokenCompact(configured)} 超过模型窗口 ${formatTokenCompact(window)}，建议先核对设置并预留输出空间。`;
      } else if (p90OverTarget) {
        badge = tightHeadroom ? '输出余量偏紧' : '历史输入高于目标';
        conclusion = `历史输入 P90 约 ${formatTokenCompact(p90Input)}，超过当前配置目标 ${formatTokenCompact(configured)}。历史请求可能使用其他模型或配置，无法据此确认实际截断。`;
      } else if (tightHeadroom) {
        badge = '输出余量偏紧';
        conclusion = `配置目标 ${formatTokenCompact(configured)} 紧贴模型窗口 ${formatTokenCompact(window)}，余量不足 10%。可考虑调低至 ≤ ${safeTarget}。`;
        if (frequentNear) conclusion += ' 近期输入也接近配置目标，调整前请核对交接频率。';
      } else if (frequentNear) {
        badge = '输入接近目标';
        conclusion = nearRatio >= 0.15
          ? `近 ${format(c.inputSamples)} 笔样本中有 ${Math.round(nearRatio * 100)}% 接近或超过配置目标 ${formatTokenCompact(configured)}。`
          : `输入 P90 已达到配置目标 ${formatTokenCompact(configured)} 的 85% 或以上。`;
        if (window === null) conclusion += ' 当前模型窗口未知。';
      } else if (window === null) {
        badge = '模型窗口未知';
        conclusion = '没有当前模型的标称窗口，暂不能判断配置是否适配。';
      } else if (configured === null) {
        badge = '配置目标未知';
        conclusion = '未读到有效配置目标，暂不能判断适配性。';
      } else if (!enough) {
        badge = '样本不足';
        conclusion = '至少需要 5 条主会话输入计量和有效的 P90，才能判断近期使用情况。';
      } else {
        badge = '配置适配';
        conclusion = `本次样本的输入 P90 为 ${formatTokenCompact(p90Input)}，约占当前模型窗口的 ${pctText(p90Ratio)}，未触发接近目标提醒。`;
      }

      if (c.estimatedInputSamples > 0) conclusion += ` 输入样本中有 ${format(c.estimatedInputSamples)} 条为估算。`;
      const hero = el('section', `sc-ctx-hero sc-ctx-hero-${tone}`);
      const heroTop = el('div', 'sc-ctx-hero-top');
      const heroTitle = el('div', 'sc-ctx-hero-title');
      heroTitle.append(el('span', `sc-pass-pill sc-pass-pill-${tone === 'unknown' ? 'muted' : tone}`, badge), el('h3', '', '上下文适配'));
      const big = el('div', 'sc-ctx-hero-figure');
      const showTargetFig = (exceeds || tightHeadroom) && isNum(targetRatio);
      const figRatio = showTargetFig ? targetRatio : (p90Ratio ?? c.p90ToConfigured);
      const figCaption = showTargetFig
        ? '配置目标 / 模型窗口'
        : isNum(p90Ratio)
          ? '高位 P90 / 当前窗口'
          : isNum(c.p90ToConfigured)
            ? '高位 P90 / 配置目标'
            : '当前窗口未知';
      big.append(el('strong', '', pctText(figRatio)), el('small', '', figCaption));
      heroTop.append(heroTitle, big);
      const heroDesc = el('p', 'sc-ctx-hero-desc', conclusion);
      const chips = el('div', 'sc-ctx-chips');
      const chip = (label, value) => {
        const node = el('span', 'sc-deep-chip');
        node.append(el('span', 'sc-ctx-chip-label', label), el('b', '', value?.text ?? String(value)));
        if (value?.title) node.title = value.title;
        return node;
      };
      chips.append(
        chip('样本数', `${format(c.inputSamples ?? 0)} 条`),
        chip('配置目标', configured !== null ? token(configured) : '未知'),
        chip('模型窗口', window !== null ? token(window) : '未知'),
      );
      hero.append(heroTop, heroDesc, chips);
      body.append(hero);

      // ---- 2. Horizontal water-level ruler ----------------------------------------
      const rulerCard = el('section', 'sc-deep-card sc-ctx-ruler-card');
      rulerCard.append(el('h3', '', '输入水位尺'));
      const max = isNum(c.scaleMax) && c.scaleMax > 0 ? c.scaleMax : Math.max(configured ?? 0, window ?? 0, p90Input ?? 0, medianInput ?? 0);
      if (!hasSamples || !max) {
        rulerCard.append(el('p', 'sc-pass-muted', '缺少主会话请求输入样本，不绘制推测比例。配置目标与模型窗口仍在上方如实列出。'));
      } else {
        const ruler = el('div', 'sc-ctx-ruler');
        const track = el('div', 'sc-ctx-ruler-track');
        const pos = (v) => Math.max(0, Math.min(100, (v / max) * 100));
        if (medianInput !== null && medianInput > 0) {
          const low = el('div', 'sc-ctx-ruler-seg sc-ctx-ruler-seg-ok');
          low.style.width = `${pos(medianInput)}%`;
          track.append(low);
        }
        if (p90Input !== null && p90Input > (medianInput ?? 0)) {
          const mid = el('div', 'sc-ctx-ruler-seg sc-ctx-ruler-seg-warn');
          mid.style.left = `${pos(medianInput ?? 0)}%`;
          mid.style.width = `${Math.max(0, pos(p90Input) - pos(medianInput ?? 0))}%`;
          track.append(mid);
        }
        ruler.append(track);
        if (configured !== null) {
          const tPos = pos(configured);
          const target = el('div', 'sc-ctx-ruler-target');
          target.style.left = `${tPos}%`;
          const tLbl = el('span', `sc-ctx-ruler-target-label${tPos > 82 ? ' sc-ctx-ruler-target-label-end' : tPos < 18 ? ' sc-ctx-ruler-target-label-start' : ''}`, '配置目标');
          target.append(tLbl);
          ruler.append(target);
        }
        if (window !== null) {
          const win = el('div', 'sc-ctx-ruler-window');
          win.style.left = `${pos(window)}%`;
          ruler.append(win);
        }
        const legend = el('div', 'sc-ctx-legend');
        const legendItem = (cls, label, value) => {
          const node = el('div', 'sc-ctx-legend-item');
          node.append(el('i', `sc-ctx-swatch ${cls}`), el('span', 'sc-ctx-legend-name', label), el('b', '', value));
          return node;
        };
        legend.append(
          legendItem('sc-ctx-swatch-ok', '中位 P50', medianInput !== null ? formatTokenCompact(medianInput) : '未知'),
          legendItem('sc-ctx-swatch-warn', '高位 P90', p90Input !== null ? formatTokenCompact(p90Input) : '未知'),
          legendItem('sc-ctx-swatch-target', '配置目标', configured !== null ? formatTokenCompact(configured) : '未知'),
          legendItem('sc-ctx-swatch-window', '模型窗口', window !== null ? formatTokenCompact(window) : '未知'),
        );
        ruler.append(legend);
        rulerCard.append(ruler);
        rulerCard.append(el('p', 'sc-pass-muted', `全宽代表 ${formatTokenCompact(max)}；蓝段为 0 → 中位 P50，黄段为 P50 → 高位 P90，虚线为配置目标，实线为模型窗口。历史样本参考，不代表单一模型实时占用。`));
      }
      body.append(rulerCard);

      // ---- 3. Three focused KPIs ---------------------------------------------------
      const tTarget = tile('配置目标', configured !== null ? token(configured) : '未知', '用于对照历史请求大小');
      tTarget.classList.add('sc-deep-fact-cool');
      const tP90 = tile('请求输入 P90', p90Input !== null ? token(p90Input) : '未知', `${format(c.inputSamples ?? 0)} 个主会话计量样本`);
      if (p90Input !== null && configured !== null && p90Input > configured) tP90.classList.add('sc-deep-fact-warn');
      else if (tone === 'ok') tP90.classList.add('sc-deep-fact-ok');
      body.append(tiles(
        tTarget,
        tP90,
        tile('近期交接笔记', c.handoffSource === 'ready' ? format(c.handoffs) : '来源不可用', c.handoffLimited ? '至少达到 30 份采样上限' : '笔记数不等于完整交接次数'),
      ));

      // ---- 4. Everything else collapsed, nothing dropped --------------------------
      const drawer = el('details', 'sc-deep-card sc-ctx-drawer');
      drawer.append(el('summary', '', '查看策略参数、极限观测与口径说明'));
      const drawerBody = el('div', 'sc-ctx-drawer-body');
      drawerBody.append(card('当前策略与观测', table(['项目', '值', '解释'], [['软交接比例', percent(c.softRatio), '配置值，不证明实际由此触发'], ['软目标 Token', format(c.softTarget), '配置目标 × 软比例'], ['保留比例', percent(c.keepRatio), '保留策略，不等于知识保留率'], ['观察到的最大请求输入', format(c.maxObservedInput), '可能含历史模型与配置，不能与当前窗口直接算占用率'], ['输入达到配置目标 85% 的样本', format(c.samplesNearTarget), '仅体量提示线，不是 COO 实际触发线'], ['交接前后 Token／触发原因／成本', '未获得可关联证据', '不凭笔记大小、条数或文件修改时间推断']])));
      drawerBody.append(card('该怎么调整', box(tightHeadroom && !frequentNear ? `建议把配置目标从 ${formatTokenCompact(configured)} 调低至 ≤ ${safeTarget}，预留约 10% 给模型输出与工具回执。${c.advice}` : c.advice), '本页不自动修改配置；调整上限请结合实际长对话与模型输出预留综合判断。'));
      drawerBody.append(details('观测边界与下一步', [c.summary, ...(c.limitations ?? [])].filter(Boolean)));
      drawer.append(drawerBody);
      body.append(drawer);
    }
    function render() {
      body.replaceChildren(); if (!data) { body.append(box(notice || '正在读取本机聚合记录…')); return; }
      if (notice) body.append(box(notice));
      if (data.versionNotice?.zh) body.append(box(data.versionNotice.zh));
      ({ tokens: renderTokens, memory: renderMemory, context: renderContext })[view]();
      const scope = view === 'memory' && data.memory.telemetry
        ? '工具与交接近 ' + data.sampleDays + ' 天 · 新增与检索近 ' + (data.memory.sampleDays ?? Math.max(14, data.sampleDays)) + ' 天'
        : '近 ' + data.sampleDays + ' 天';
      body.append(el('p', 'sc-pass-muted', scope + ' · ' + data.usage.timezone + ' · 更新于 ' + new Date(data.generatedAt).toLocaleString('zh-CN', { timeZone: data.usage.timezone }) + ' · 仅统计已知样本'));
      body.append(el('p', 'sc-pass-muted', data.disclosure));
    }
    async function load(force) {
      try { const result = await ctx.invoke('passiveReport', [!!force]); if (ctx.signal?.aborted) return; if (!result?.ok || !result.report) throw Error('unavailable'); data = result.report; render(); }
      catch { notice = '读取诊断记录失败，请稍后刷新。未用演示数据替代真实统计。'; render(); }
    }
    const refresh = button('刷新数据', async () => { if (busy) return; busy = true; refresh.disabled = true; try { await load(true); } finally { busy = false; refresh.disabled = false; } });
    const download = button('导出诊断报告', async () => {
      try { const result = await ctx.invoke('passiveText', []); if (!result?.ok) throw Error('export'); const url = URL.createObjectURL(new Blob([result.text], { type: 'text/plain;charset=utf-8' })); const a = el('a'); a.href = url; a.download = '鱼鱼体检-日常被动诊断.txt'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
      catch { notice = '导出未完成，请稍后重试。'; render(); }
    });
    actions.append(refresh, download); render(); await load(false);
  } };
}

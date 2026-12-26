/** Inlined into dist/webui.js by tools/sync-fish-watch.mjs. No external dependencies. */
export function renderFishWatchSection(watch, ctx) {
  const zh = String(ctx.language ?? 'zh').toLowerCase().startsWith('zh');
  const t = (z, e) => (zh ? z : e);
  const make = (tag, cls = '', text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  };
  const NS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  };

  const makeRhythmWave = (bars, topBucket) => {
    const wrap = make('div', 'sc-ed-wave-wrap');
    const w = 340;
    const h = 86;
    const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'sc-ed-wave-svg', 'aria-hidden': 'true' });
    const maxPct = Math.max(20, ...bars.map((b) => b.pct));
    const pts = bars.map((b, i) => {
      const x = 32 + i * ((w - 64) / Math.max(1, bars.length - 1));
      const y = 64 - Math.round((b.pct / maxPct) * 44);
      return { x, y, ...b };
    });
    svg.append(
      svgEl('line', { x1: 16, y1: 30, x2: w - 16, y2: 30, class: 'sc-ed-wave-grid' }),
      svgEl('line', { x1: 16, y1: 58, x2: w - 16, y2: 58, class: 'sc-ed-wave-grid' }),
    );
    if (pts.length >= 2) {
      let d = `M ${pts[0].x} ${pts[0].y}`;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        const cx = (p0.x + p1.x) / 2;
        d += ` C ${cx} ${p0.y}, ${cx} ${p1.y}, ${p1.x} ${p1.y}`;
      }
      const areaD = `${d} L ${pts[pts.length - 1].x} ${h - 6} L ${pts[0].x} ${h - 6} Z`;
      svg.append(
        svgEl('path', { d: areaD, class: 'sc-ed-wave-area' }),
        svgEl('path', { d, class: 'sc-ed-wave-line' }),
      );
      for (const pt of pts) {
        const isPeak = pt.key === topBucket;
        svg.append(svgEl('line', { x1: pt.x, y1: pt.y, x2: pt.x, y2: h - 6, class: 'sc-ed-wave-stem' }));
        if (isPeak) svg.append(svgEl('circle', { cx: pt.x, cy: pt.y, r: 8, class: 'sc-ed-wave-halo' }));
        svg.append(svgEl('circle', { cx: pt.x, cy: pt.y, r: isPeak ? 4 : 2.5, class: isPeak ? 'sc-ed-wave-dot is-peak' : 'sc-ed-wave-dot' }));
      }
    }
    wrap.append(svg);

    const icons = { morning: '🌅', day: '☀️', evening: '🌇', night: '🌙' };
    const legend = make('div', 'sc-ed-wave-legend');
    for (const b of bars) {
      const item = make('div', `sc-ed-wave-item${b.key === topBucket ? ' is-peak' : ''}`);
      item.append(
        make('span', 'sc-ed-wave-pct', `${icons[b.key] || ''} ${b.pct}%`),
        make('span', 'sc-ed-wave-lbl', b.label),
      );
      legend.append(item);
    }
    wrap.append(legend);
    return wrap;
  };

  const root = make('section', 'sc-ed-root sc-ed-embedded');
  const g = watch.gauges ?? {};
  const scope = watch.scope ?? {};
  const compare = watch.monthComparison ?? {};
  const { recentDays = 14, olderDays = 45 } = scope;
  const insufficient = t('样本不足', 'Not enough data');
  const days = (n) => Number.isFinite(n) && n > 0 ? t(`近 ${n} 天`, `Last ${n}d`) : '';
  const summary = (...parts) => parts.filter(Boolean).join(' · ');
  const avgLength = (period, count, avg) => summary(period,
    Number.isFinite(count) && t(`${count} 份`, `${count} docs`),
    Number.isFinite(avg) && t(`均 ${avg} 字`, `avg ${avg} chars`));

  // 1. 一行观察抬头（生态小徽章 + 一键复制观察摘要）
  const bar = make('div', 'sc-ed-embed-bar');
  const left = make('div', 'sc-ed-embed-left');
  left.append(make('span', 'sc-ed-eyebrow', t('鱼鱼观察 · 近期动态', 'FISH WATCH · RECENT SHIFTS')));
  const badgesWrap = make('div', 'sc-ed-badges');
  for (const b of watch.badges ?? []) {
    const pill = make('span', 'sc-ed-badge-pill');
    pill.append(make('span', '', `${b.icon} ${b.title}`), make('b', '', b.detail));
    badgesWrap.append(pill);
  }
  left.append(badgesWrap);
  const copyLabel = t('复制观察摘要', 'Copy watch summary');
  const btnCopy = make('button', 'sc-ed-btn-primary', copyLabel);
  btnCopy.type = 'button';
  btnCopy.disabled = !watch.weeklyReportText;
  btnCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(watch.weeklyReportText);
      btnCopy.textContent = t('已复制', 'Copied');
    } catch {
      btnCopy.textContent = t('复制失败，请检查剪贴板权限', 'Copy failed. Check clipboard access.');
    }
    ctx.timeout?.(() => { btnCopy.textContent = copyLabel; }, 2400);
  }, { signal: ctx.signal });
  bar.append(left, btnCopy);
  root.append(bar);

  // 2. 中间三栏：极简呼吸点 + 衬线大数字 + 能量刻度
  const vitals = make('div', 'sc-ed-vitals');
  const vitalItems = [
    {
      eyebrow: t('心境舒展', 'MOOD EASE'),
      val: g.moodEase,
      pct: g.moodEase,
      state: Number.isFinite(g.moodEase) ? t('参考值', 'Estimate') : insufficient,
      sub: summary(days(scope.moodDays),
        Number.isFinite(scope.moodSamples) && t(`${scope.moodSamples} 条情绪记录`, `${scope.moodSamples} mood records`),
        Number.isFinite(g.moodAvg) && t(`均值 ${g.moodAvg}`, `avg ${g.moodAvg}`)) || t('暂无情绪记录', 'No mood records'),
      tone: 'sage',
    },
    {
      eyebrow: t('规则松弛', 'RULE FREEDOM'),
      val: g.ruleEase,
      pct: g.ruleEase,
      state: Number.isFinite(g.ruleEase) ? t('参考值', 'Estimate') : insufficient,
      sub: Number.isFinite(g.ruleHits)
        ? t(`硬约束与配额命中 ${g.ruleHits} 次`, `${g.ruleHits} hard rule or quota matches`)
        : t('暂无可用规则统计', 'Rule counts unavailable'),
      tone: 'sky',
    },
    {
      eyebrow: t('记录篇均字数变化', 'AVG. RECORD LENGTH CHANGE'),
      val: Number.isFinite(compare.deltaPct) ? `${compare.deltaPct > 0 ? '+' : ''}${compare.deltaPct}%` : null,
      pct: Number.isFinite(compare.deltaPct) ? Math.abs(compare.deltaPct) : null,
      state: avgLength(days(recentDays), compare.recentDocs, compare.recentAvgChars),
      sub: avgLength(t(`${recentDays + 1}–${olderDays} 天前`, `${recentDays + 1}–${olderDays}d ago`), compare.olderDocs, compare.olderAvgChars),
      tone: 'amber',
    },
  ];
  for (const item of vitalItems) {
    const box = make('div', `sc-ed-vital sc-ed-tone-${item.tone}`);
    const top = make('div', 'sc-ed-vital-top');
    top.append(make('span', 'sc-ed-eyebrow', item.eyebrow));
    const measured = Number.isFinite(item.pct);
    if (measured) top.append(make('span', 'sc-ed-orb'));
    const body = make('div', 'sc-ed-vital-body');
    body.append(make('span', 'sc-ed-vital-num', measured ? String(item.val) : '—'), make('span', 'sc-ed-vital-state', item.state));
    const meter = make('div', 'sc-ed-mini-track');
    if (measured) {
      const fill = make('div', 'sc-ed-mini-fill');
      fill.style.width = `${Math.max(0, Math.min(100, item.pct))}%`;
      meter.append(fill);
    }
    box.append(top, body, meter, make('div', 'sc-ed-vital-sub', item.sub));
    vitals.append(box);
  }
  root.append(vitals);

  // 3. 下方两栏：24H 活跃波浪 + 近期挂心与口癖
  const lower = make('div', 'sc-ed-lower');

  const waveCard = make('div', 'sc-ed-panel');
  const waveHead = make('div', 'sc-ed-panel-head');
  const samples = watch.habits?.sampleCount ?? scope.sessionSamples;
  const bars = Array.isArray(watch.habits?.rhythmBars) ? watch.habits.rhythmBars : [];
  const hasWave = samples > 0 && bars.length === 4
    && bars.every((b) => Number.isFinite(b.pct)) && bars.some((b) => b.pct > 0);
  const topBucket = hasWave ? watch.habits?.topBucket : null;
  const peakRange = ({
    morning: '05:00–10:00',
    day: '10:00–18:00',
    evening: '18:00–23:00',
    night: '23:00–05:00',
  })[topBucket];
  waveHead.append(
    make('span', 'sc-ed-eyebrow', t('24H 活跃波浪', '24H ACTIVITY WAVE')),
    make('span', 'sc-ed-panel-meta', peakRange ? t(`高峰 ${peakRange}`, `Peak ${peakRange}`) : t('暂无明确高峰', 'No clear peak')),
  );
  waveCard.append(waveHead);
  if (hasWave) waveCard.append(makeRhythmWave(bars, topBucket));
  waveCard.append(make('p', 'sc-ed-wave-note', summary(days(scope.sampleDays),
    Number.isFinite(samples) && t(`${samples} 次主会话请求`, `${samples} main requests`),
    hasWave ? watch.habits.playfulNote : t('暂时无法判断活跃时段', 'Activity pattern unavailable'))));

  const mindCard = make('div', 'sc-ed-panel');
  const mindHead = make('div', 'sc-ed-panel-head');
  mindHead.append(
    make('span', 'sc-ed-eyebrow', t('话题与常用语', 'TOPICS & PHRASES')),
    make('span', 'sc-ed-panel-meta', t('0 Token 本地', '0-token local')),
  );
  mindCard.append(mindHead);

  const iconMap = { coding: '💻', music: '🎧', art: '🎨', food: '🍰', sleep: '🛌', game: '🎮', chat: '🫧' };
  const favs = (watch.favorites ?? []).filter((f) => Number.isFinite(f.recentHits)).slice(0, 3);
  const maxHits = Math.max(1, ...favs.map((f) => f.recentHits));
  if (favs.length) {
    mindCard.append(make('div', 'sc-ed-panel-meta', t(`近 ${recentDays} 天关键词命中`, `Keyword hits in the last ${recentDays}d`)));
    const list = make('div', 'sc-ed-hair-list');
    for (const f of favs) {
      const row = make('div', 'sc-ed-hair-row');
      const meta = make('div', 'sc-ed-hair-top');
      meta.append(make('span', 'sc-ed-hair-name', `${iconMap[f.key] || '✨'} ${f.label}`), make('span', 'sc-ed-hair-cnt', `${f.recentHits}${t('次', 'x')}`));
      const line = make('div', 'sc-ed-hair-track');
      const fill = make('div', 'sc-ed-hair-fill');
      fill.style.width = `${(f.recentHits / maxHits) * 100}%`;
      line.append(fill);
      row.append(meta, line);
      list.append(row);
    }
    mindCard.append(list);
  }

  const words = [
    ...(watch.catchphrases ?? []).slice(0, 3).map((c) => `「${c.phrase}」`),
    ...(watch.addressing ?? []).slice(1, 3).map((a) => `「${a.term}」`),
  ].slice(0, 4);
  if (words.length) {
    const row = make('div', 'sc-ed-tags-inline');
    for (const w of words) row.append(make('span', 'sc-ed-chip', w));
    mindCard.append(row);
  }
  const lingeringOne = watch.lingering?.[0];
  if (lingeringOne) {
    mindCard.append(make('div', 'sc-ed-note', `📌 ${lingeringOne.snippet}`));
  }
  if (!favs.length && !words.length && !lingeringOne) {
    mindCard.append(make('p', 'sc-ed-wave-note', t('暂无可展示的话题或常用语。', 'No topics or recurring phrases available.')));
  }

  lower.append(waveCard, mindCard);
  root.append(lower);

  const tlFirst = watch.timeline?.[0];
  if (tlFirst) {
    root.append(make('div', 'sc-ed-foot-txt', `${tlFirst.date} · ${tlFirst.text}`));
  }

  return root;
}

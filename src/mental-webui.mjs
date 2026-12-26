/** Inlined into dist/webui.js by tools/sync-mental-webui.mjs. No external dependencies. */
export function makeMentalCheckupPanel() {
  return {
    async mount(ctx) {
      const zh = String(ctx.language ?? 'zh').toLowerCase().startsWith('zh');
      const t = (z, e) => (zh ? z : e);
      const make = (tag, className = '', text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = String(text);
        return node;
      };
      const fmt = (n) => (Number.isFinite(n) ? Number(n).toLocaleString(zh ? 'zh-CN' : 'en-US') : t('未知', 'Unknown'));
      const applyUiPrefs = (uiPrefs) => {
        const prefs = uiPrefs && typeof uiPrefs === 'object' ? uiPrefs : {};
        const palette = String(prefs.panelPalette ?? 'auto');
        if (palette === 'auto') ctx.root.removeAttribute('data-sc-palette');
        else ctx.root.dataset.scPalette = palette;
        if (['balanced', 'gentle', 'strict'].includes(prefs.qaTone)) ctx.root.dataset.scQaTone = prefs.qaTone;
        else ctx.root.removeAttribute('data-sc-qa-tone');
      };
      ctx.root.classList.add('sc-panel');
      const root = make('div', 'sc-root sc-mental-root');
      ctx.root.append(root);

      let overview = null;
      let status = null;
      let selectedIds = null;
      let consent = false;
      let busy = false;
      let notice = '';
      let noticeTone = 'plain';
      let copiedPack = '';
      let recommendPack = false;
      const checkedTips = new Set();

      const writeClipboard = async (textToCopy) => {
        try {
          if (globalThis.navigator?.clipboard?.writeText) {
            await globalThis.navigator.clipboard.writeText(textToCopy);
            return true;
          }
        } catch {}
        if (typeof document.execCommand === 'function') {
          const ta = make('textarea');
          try {
            ta.value = textToCopy;
            ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body?.append?.(ta);
            ta.select?.();
            return document.execCommand('copy');
          } catch {} finally { ta.remove?.(); }
        }
        return false;
      };

      const setNotice = (msg, tone = 'plain') => {
        notice = msg;
        noticeTone = tone;
        ctx.ui?.toast?.(msg, tone === 'warn' ? 'warn' : 'plain');
      };

      const errLabel = (code, detail = '') => {
        const map = {
          'consent-required': t('请先勾选下方的发送确认框。', 'Please confirm the data scope checkbox first.'),
          'no-readable-files': t('所选文件为空或当前不可读，请至少保留一个存在的文件。', 'Selected files are empty or unreadable.'),
          'already-running': t('当前已有体检或深读任务正在运行，请稍候。', 'Another checkup task is already running.'),
          'provider-protocol-unsupported': t('当前模型接口暂不支持隔离直连，请使用「一键复制无打扰排查包」（零消耗）。', 'Current provider protocol does not support isolated scan; use Copy Review Pack (0 tokens).'),
          'opencode-go-key-unavailable': t('缺少 OpenCode Go 专用密钥。请核对提供方密钥或 OPENCODE_API_KEY，也可复制排查包。', 'Missing OpenCode Go key. Check the configured key or OPENCODE_API_KEY, or copy a review pack.'),
        'opencode-go-endpoint-unsupported': t('当前 OpenCode Go 地址不支持深读，请核对 HTTPS 地址和接口类型。', 'Unsupported OpenCode Go endpoint. Check the HTTPS address and API type.'),
        'provider-key-unavailable': t('当前提供方缺少可用 API 密钥，暂无法本机直连（可使用复制排查包）。', 'Provider API key missing for isolated scan (you can copy the review pack).'),
          'reservation-or-context-unavailable': t('所选文件合计超出当前模型上下文预算，请取消勾选部分可选文件后再试。', 'Selected files exceed current model context budget. Uncheck some optional files and retry.'),
          timeout: t('请求超时，已自动中止；不会写入任何记忆。', 'Request timed out and aborted safely; nothing was written.'),
          'request-failed': detail ? t(`接口请求失败（${detail}）`, `Request failed (${detail})`) : t('模型接口调用失败，可用复制排查包替代。', 'Model request failed. You can copy the review pack instead.'),
          'empty-content-reasoning': t('已上报输出用量，但没有收到有效正文，原因未知。可先复制排查包。', 'Output tokens were reported, but no usable text was returned. The cause is unknown. Try Copy Review Pack.'),
          'empty-response': detail || t('模型返回了空内容，建议改用「一键复制无打扰排查包」。', 'Model returned an empty response. Try Copy Review Pack instead.'),
          'invalid-json': t('模型返回格式异常或缺少有效的报告正文。可先复制排查包。', 'The response was malformed or had no usable report. Try Copy Review Pack.'),
          'scan-failed': detail ? t(`隔离深读未能完成（${detail}），可用复制排查包替代。`, `Isolated scan failed (${detail}). You can copy the review pack instead.`) : t('隔离深读未能完成，可用「一键复制无打扰排查包」替代。', 'Isolated scan failed. You can copy the review pack instead.'),
        };
        const fallback = detail ? t(`操作未完成（${code || '未知状态'}：${detail}）`, `Operation could not complete (${code || 'unknown'}: ${detail})`) : t(`操作未完成（${code || '未知状态'}）`, `Operation could not complete (${code || 'unknown'})`);
        return map[code] ?? fallback;
      };

      const pulseSvg = () => {
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('viewBox', '0 0 48 48');
        svg.setAttribute('fill', 'none');
        const heart = document.createElementNS(NS, 'path');
        heart.setAttribute('d', 'M24 40s-13.5-8.2-13.5-18.2c0-4.6 3.5-8.3 8-8.3 2.5 0 4.8 1.2 5.5 3.1.7-1.9 3-3.1 5.5-3.1 4.5 0 8 3.7 8 8.3C37.5 31.8 24 40 24 40Z');
        heart.setAttribute('fill', 'currentColor');
        heart.setAttribute('fill-opacity', '0.10');
        heart.setAttribute('stroke', 'currentColor');
        heart.setAttribute('stroke-width', '2');
        heart.setAttribute('stroke-linejoin', 'round');
        const wave = document.createElementNS(NS, 'path');
        wave.setAttribute('d', 'M12.5 23.5h5.2l2.3-4.8 3.6 9.2 3.1-6.4 2.1 2h6.7');
        wave.setAttribute('stroke', 'currentColor');
        wave.setAttribute('stroke-width', '2.1');
        wave.setAttribute('stroke-linecap', 'round');
        wave.setAttribute('stroke-linejoin', 'round');
        svg.append(heart, wave);
        return svg;
      };

      const qaLabel = (state) => ({
        ok: t('本项未触发提醒', 'No alert in this sample'),
        warn: t('留意', 'Review'), bad: t('需处理', 'Needs attention'), unknown: t('待确认', 'Unknown'),
      })[state] ?? t('待确认', 'Unknown');

      const summarizeMentalHero = ({ qaData, fishData, rtData, activeTokens, activeLevelLabel, loadKnown, loadWarn, hasLiveRt }) => {
        const items = Array.isArray(qaData?.items) ? qaData.items.filter(Boolean) : [];
        const { rules, distress, mood, consistency } = Object.fromEntries(items.map((x) => [x.id, x]));
        const flagged = (entry) => ['warn', 'bad'].includes(entry?.status);
        const checked = (entry) => entry?.status === 'ok' || flagged(entry);
        const heartWarn = flagged(distress) || flagged(mood);
        const ruleWarn = qaData?.rules?.constraintsHigh ?? flagged(rules);
        const toneWarn = flagged(fishData);
        const hasAll = [rules, distress, mood, consistency, fishData].every(checked) && loadKnown;
        const needReview = heartWarn || ruleWarn || toneWarn || flagged(consistency) || loadWarn;
        const urgent = (flagged(distress) && flagged(mood)) || items.some((x) => x.status === 'bad');
        const tone = urgent ? 'strain' : needReview ? 'warm' : hasAll ? 'calm' : 'muted';
        const pillTone = urgent ? 'bad' : needReview ? 'warn' : hasAll ? 'ok' : 'muted';
        const pillText = needReview ? t('建议复核', 'Review') : hasAll ? t('未触发提醒', 'No alerts') : t('待采样', 'Pending');
        let stateWord = t('部分项目还缺样本', 'More samples needed');
        let lead = t('各项独立判断，缺少记录的项目暂不下结论。', 'Each check uses its own records. Missing evidence stays unknown.');
        if (heartWarn) {
          stateWord = flagged(distress) && flagged(mood) ? t('情绪均值偏低，笔记也有线索', 'Low mood average and note matches')
            : flagged(distress) ? t('笔记命中自我怀疑线索', 'Self-doubt keywords in notes') : t('近期情绪均值偏低', 'Low recent mood average');
          lead = t('可以对照近期记录和原句，看看这些信号出现在哪些情境。', 'Check the original wording and surrounding events for context.');
        } else if (flagged(consistency)) {
          stateWord = t('近期言行与测验基线有差异', 'Recent behavior differs from baseline');
          lead = t('可在画像与观察里对照测验结果和近期样本。', 'Compare the recent sample with the baseline in Profile & Watch.');
        } else if (ruleWarn || toneWarn) {
          stateWord = ruleWarn ? t('硬约束数量偏多', 'Many hard constraints') : t('样本中有重复表达模式', 'Repeated phrase patterns');
          lead = t('结合下方命中的原句，判断是否需要调整。', 'Read the matched excerpts before deciding what to change.');
        } else if (loadWarn) {
          stateWord = t('运行提示词占窗偏高', 'High prompt load');
          lead = t('可在体量构成里查看占比最高的模块。', 'See which blocks use the most space below.');
        } else if (hasAll) {
          stateWord = t('本次抽查未触发提醒', 'No alerts in this sample');
          lead = t('初筛只检查已采集的记录和预设规则，仍需结合语境判断。', 'These checks cover sampled records and predefined patterns. Context matters.');
        }

        const heartFacetVal = [
          flagged(mood) ? t('均值偏低', 'Low mean') : checked(mood) ? t('均值未偏低', 'Mean above alert level') : t('情绪待采样', 'Mood pending'),
          flagged(distress) ? t('笔记有线索', 'Note matches') : checked(distress) ? t('笔记未命中', 'No note hits') : t('笔记待补充', 'Notes pending'),
        ].join(' · ');
        const heartFacetState = heartWarn ? 'warn' : checked(mood) && checked(distress) ? 'ok' : 'unknown';
        const hits = Number.isFinite(fishData?.hitCount) ? fishData.hitCount : null;
        const ruleFacetVal = [
          ruleWarn ? t('约束偏多', 'Many constraints') : checked(rules) ? t('约束未超线', 'Within rule limit') : t('规则待采样', 'Rules pending'),
          !checked(fishData) ? t('语料待补充', 'Speech pending') : hits === 0 ? t('套话未命中', 'No phrase hits')
            : hits !== null ? t(`表达命中 ${fmt(hits)} 处`, `${fmt(hits)} phrase hits`) : t('见语料抽查', 'See sample'),
        ].join(' · ');
        const ruleFacetState = ruleWarn || toneWarn ? 'warn' : checked(rules) && checked(fishData) ? 'ok' : 'unknown';
        const loadFacetVal = loadKnown
          ? t(`窗占 ${rtData.windowPct}% · ${activeLevelLabel}`, `${rtData.windowPct}% window · ${activeLevelLabel}`)
          : hasLiveRt && Number.isFinite(activeTokens)
            ? t(`约 ${fmt(activeTokens)} tok · 窗口未知`, `~${fmt(activeTokens)} tok · window unknown`)
            : t('运行提示词待采样', 'Live prompts pending');
        const loadFacetState = !loadKnown ? 'unknown' : loadWarn ? 'warn' : 'ok';

        return {
          tone,
          pillText,
          pillTone,
          stateWord,
          lead,
          facets: [
            { label: t('心绪与内耗', 'Mood & distress'), value: heartFacetVal, state: heartFacetState },
            { label: t('约束与表达', 'Rules & tone'), value: ruleFacetVal, state: ruleFacetState },
            { label: t('前级脑容量', 'Prompt load'), value: loadFacetVal, state: loadFacetState },
          ],
        };
      };

      async function load() {
        try {
          const [ov, st] = await Promise.all([
            ctx.invoke('mentalOverview', [zh ? 'zh' : 'en']),
            ctx.invoke('mentalStatus', []),
          ]);
          if (ov?.ok) {
            consent = false;
            overview = ov;
            applyUiPrefs(overview.uiPrefs);
          }
          if (st?.ok) status = st;
          if (!selectedIds && Array.isArray(overview?.files)) {
            selectedIds = new Set(overview.files.filter((f) => f.exists && f.defaultSelected).map((f) => f.id));
            if (!selectedIds.size) {
              for (const f of overview.files) if (f.exists) { selectedIds.add(f.id); break; }
            }
          }
        } catch {
          notice = t('未能读取本地心理体检数据，请刷新重试。', 'Unable to read local wellbeing overview. Please refresh.');
          noticeTone = 'warn';
        }
        if (!ctx.signal?.aborted) paint();
      }

      async function runBuildPack() {
        const ids = [...(selectedIds ?? [])];
        if (!ids.length) { setNotice(t('请至少勾选 1 个材料。', 'Please select at least 1 item.'), 'warn'); paint(); return; }
        busy = true; notice = ''; copiedPack = ''; paint();
        try {
          const res = await ctx.invoke('mentalBuildPack', [{ selectedIds: ids, language: zh ? 'zh' : 'en' }]);
          if (!res?.ok) { setNotice(errLabel(res?.error), 'warn'); return; }
          const copied = await writeClipboard(res.packText);
          if (copied) {
            setNotice(t(`已复制完整排查包（${res.fileCount} 份材料 · 约 ${fmt(res.estTokens)} tok，0 消耗）！请切到外部 AI（如 DeepSeek / 豆包 / ChatGPT）开「新对话」直接粘贴发送，勿发给日常主对话。`, `Copied full review pack (${res.fileCount} items · ~${fmt(res.estTokens)} tok, 0 tokens). Open a new chat in any external AI (ChatGPT / Claude / DeepSeek) and paste directly—do not send inside main chat.`), 'plain');
          } else {
            copiedPack = res.packText;
            setNotice(t('浏览器禁止自动写入剪贴板，已在下方展开只读文本框供全选复制。', 'Clipboard blocked; review pack expanded below for manual copy.'), 'plain');
          }
        } catch {
          setNotice(t('生成排查包失败，请稍后重试。', 'Failed to build review pack.'), 'warn');
        } finally {
          busy = false;
          if (!ctx.signal?.aborted) paint();
        }
      }

      async function runDeepScan() {
        const ids = [...(selectedIds ?? [])];
        if (!ids.length || !consent || busy) return;
        consent = false;
        busy = true; notice = ''; copiedPack = ''; recommendPack = false; paint();
        try {
          const res = await ctx.invoke('mentalDeepScan', [{ selectedIds: ids, accepted: true, language: zh ? 'zh' : 'en' }]);
          if (!res?.ok) {
            if (['empty-content-reasoning', 'invalid-json', 'empty-response', 'provider-protocol-unsupported'].includes(res?.error)) recommendPack = true;
            setNotice(errLabel(res?.error, res?.detail), 'warn');
            return;
          }
          status = { ok: true, busy: false, lastResult: res };
          setNotice(t('深读已完成，分享前请核对原句和隐私信息。', 'Review complete. Check excerpts and private details before sharing.'), 'plain');
        } catch {
          recommendPack = true;
          setNotice(t('深度排查未能完成，可点击「一键复制无打扰排查包」交给外部 AI。', 'Deep review failed; you can copy the review pack instead.'), 'warn');
        } finally {
          busy = false;
          if (!ctx.signal?.aborted) paint();
        }
      }

      function paint() {
        root.replaceChildren();
        if (!overview) {
          root.append(make('div', 'sc-deep-callout', notice || t('正在本地只读扫描心理体检与提示词信息…', 'Scanning workspace wellbeing & prompt load locally…')));
          return;
        }
        const weight = overview.weight ?? {};
        const rt = overview.runtimeStats ?? {};
        const rhythm = overview.rhythm ?? {};
        const files = Array.isArray(overview.files) ? overview.files : [];
        const cap = overview.deepCapability ?? {};
        const last = status?.lastResult?.ok ? status.lastResult : null;
        const scan = last?.result ?? null;
        const scanDate = last?.generatedAt ? new Date(last.generatedAt) : null;
        const scanTime = Number.isFinite(scanDate?.getTime())
          ? scanDate.toLocaleString(zh ? 'zh-CN' : 'en-US', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
          : t('时间未知', 'Time unknown');
        const previousReview = t(`上次深读 · ${scanTime}`, `Last review · ${scanTime}`);
        const hasRt = Boolean(rt.available && Array.isArray(rt.segments) && rt.segments.length);
        const activeTokens = hasRt ? rt.totalEstTokens : weight.totalEstTokens;
        const loadKnown = hasRt && Number.isFinite(rt.windowPct) && ['light', 'moderate', 'heavy', 'high'].includes(rt.level);
        const loadWarn = loadKnown && (rt.level === 'heavy' || rt.level === 'high');
        const activeLevelLabel = loadKnown ? rt.levelLabel : hasRt ? t('窗口未知', 'Window unknown') : t('仅静态估算', 'Static estimate only');
        const name = overview.companionName || 'Coo';

        // 1. 第一层：通栏舒展心理健康总览舞台（融合 1.3.0 通栏呼吸感 + 1.4.x 三维状态药丸，不设机械分数环）
        const qa = overview.wellbeingQa;
        const fb = overview.fishBagu;
        const summary = summarizeMentalHero({
          qaData: qa,
          fishData: fb,
          rtData: rt,
          activeTokens,
          loadKnown,
          loadWarn,
          activeLevelLabel,
          hasLiveRt: hasRt,
        });

        const stageToneCls = summary.tone === 'warm'
          ? ' sc-mental-stage-warm'
          : summary.tone === 'strain'
            ? ' sc-mental-stage-strain'
            : summary.tone === 'muted'
              ? ' sc-mental-stage-muted'
              : '';
        const hero = make('section', `sc-hero sc-mental-stage${stageToneCls}`);
        const stageTop = make('div', 'sc-mental-stage-top');
        const stageLeft = make('div', 'sc-mental-stage-left');
        const orb = make('span', 'sc-mental-orb');
        orb.setAttribute('aria-hidden', 'true');
        orb.append(pulseSvg());

        const stageCopy = make('div', 'sc-mental-stage-copy');
        const eyebrow = make('div', 'sc-mental-eyebrow');
        eyebrow.append(document.createTextNode(`• ${t(`${name} · 心理健康简报`, `${name} · Wellbeing overview`)}`));
        if (summary.pillText) eyebrow.append(make('span', `sc-mental-pill sc-mental-pill-${summary.pillTone}`, summary.pillText));
        stageCopy.append(eyebrow, make('h2', '', summary.stateWord), make('p', 'sc-mental-stage-desc', summary.lead));
        if (scan?.headline || scan?.summary) {
          const previous = [scan.headline, scan.summary].filter(Boolean).join(' · ');
          stageCopy.append(make('p', 'sc-mental-hero-scan-note', `${previousReview} · ${previous}`));
        }
        stageLeft.append(orb, stageCopy);

        const heroActions = make('div', 'sc-mental-stage-actions');
        const refreshBtn = make('button', 'sc-deep-button', busy ? t('扫描中…', 'Scanning…') : t('刷新初筛', 'Refresh'));
        refreshBtn.type = 'button'; refreshBtn.disabled = busy;
        refreshBtn.addEventListener('click', () => void load(), { signal: ctx.signal });
        const deepJumpBtn = make('button', 'sc-deep-button', t('深读排查', 'Deep scan'));
        deepJumpBtn.type = 'button';
        deepJumpBtn.addEventListener('click', () => {
          root.querySelector?.('#sc-mental-deep')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }, { signal: ctx.signal });
        const personaBtn = make('button', 'sc-deep-button', t('画像与观察', 'Profile & Watch'));
        personaBtn.type = 'button';
        personaBtn.addEventListener('click', () => { ctx.navigate?.('persona'); }, { signal: ctx.signal });
        heroActions.append(refreshBtn, deepJumpBtn, personaBtn);
        stageTop.append(stageLeft, heroActions);

        const stageStats = make('div', 'sc-mental-stage-stats');
        for (const facet of summary.facets) {
          const pill = make('span', `sc-mental-stage-pill sc-mental-stage-pill-${facet.state || 'unknown'}`);
          const fDot = make('span', `sc-qa-dot sc-qa-dot-${facet.state}`);
          fDot.setAttribute('aria-hidden', 'true');
          pill.append(
            fDot,
            make('span', 'sc-mental-stage-pill-k', `${facet.label} ·`),
            make('span', 'sc-mental-stage-pill-v', facet.value),
          );
          stageStats.append(pill);
        }
        const heroMeta = make('span', 'sc-mental-stage-meta');
        heroMeta.textContent = [
          t(`近记 ${fmt(rhythm.notesActive ?? 0)} 篇`, `${fmt(rhythm.notesActive ?? 0)} notes`),
          t(`情绪 ${fmt(rhythm.moodRecords ?? 0)} 条`, `${fmt(rhythm.moodRecords ?? 0)} mood`),
          scan ? t('含上次深读摘要，查看不调用模型', 'Previous review shown without a new model call') : t('本地初筛（0 Token 本地只读）', 'Local screening (0 tokens; local read-only)'),
        ].join(' · ');
        stageStats.append(heroMeta);

        hero.append(stageTop, stageStats);
        root.append(hero);

        if (notice) root.append(make('div', `sc-deep-callout${noticeTone === 'warn' ? ' sc-deep-callout-warn' : ''}`, notice));

        let qaWrapNode = null;
        if (qa?.items?.length) {
          const qaWrap = make('section', 'sc-qa-wrap');
          const qaHead = make('header', 'sc-qa-head');
          const qaStatus = ['bad', 'warn'].find((v) => qa.items.some((item) => item.status === v))
            ?? (['rules', 'distress', 'mood', 'consistency'].every((id) => qa.items.some((x) => x.id === id && x.status === 'ok')) ? 'ok' : 'unknown');
          const qaDot = make('span', `sc-qa-dot sc-qa-dot-${qaStatus}`);
          qaDot.setAttribute('role', 'img');
          qaDot.setAttribute('aria-label', qaLabel(qaStatus));
          qaHead.append(make('h3', 'sc-qa-title', t('心理健康 · 4 问快诊', 'Wellbeing · Four quick questions')), qaDot);
          qaWrap.append(qaHead);
          if (qa.headline) qaWrap.append(make('p', 'sc-qa-headline', qa.headline));
          const qaGrid = make('div', 'sc-qa-grid sc-qa-g2');
          for (const item of qa.items) {
            const card = make('article', 'sc-qa-item');
            const st = ['ok', 'warn', 'bad'].includes(item.status) ? item.status : 'unknown';
            const dot = make('span', `sc-qa-dot sc-qa-dot-${st}`);
            dot.setAttribute('role', 'img');
            dot.setAttribute('aria-label', qaLabel(st));
            const copy = make('div', 'sc-qa-copy sc-mental-qa-copy');
            copy.append(
              make('span', 'sc-qa-question', item.question ?? ''),
              make('p', 'sc-qa-answer sc-mental-qa-answer', item.answer ?? ''),
              make('p', 'sc-qa-detail', item.detail ?? ''),
            );
            if (Array.isArray(item.sparkPoints) && item.sparkPoints.length >= 2) {
              const svgNs = 'http://www.w3.org/2000/svg';
              const spark = document.createElementNS(svgNs, 'svg');
              spark.setAttribute('viewBox', '0 0 140 28');
              spark.setAttribute('class', 'sc-mental-spark');
              spark.setAttribute('aria-hidden', 'true');
              const pts = item.sparkPoints;
              const min = Math.min(-0.5, ...pts), max = Math.max(0.5, ...pts), span = Math.max(0.2, max - min);
              const coords = pts.map((v, idx) => {
                const x = (idx / (pts.length - 1)) * 132 + 4;
                const y = 24 - ((v - min) / span) * 20;
                return `${x.toFixed(1)},${y.toFixed(1)}`;
              });
              const poly = document.createElementNS(svgNs, 'polyline');
              poly.setAttribute('fill', 'none');
              poly.setAttribute('stroke', 'currentColor');
              poly.setAttribute('stroke-width', '2');
              poly.setAttribute('stroke-linecap', 'round');
              poly.setAttribute('stroke-linejoin', 'round');
              poly.setAttribute('points', coords.join(' '));
              spark.append(poly);
              const last = coords[coords.length - 1].split(',');
              const endDot = document.createElementNS(svgNs, 'circle');
              endDot.setAttribute('cx', last[0]); endDot.setAttribute('cy', last[1]); endDot.setAttribute('r', '2.8');
              endDot.setAttribute('fill', 'currentColor');
              spark.append(endDot);
              copy.append(spark);
            }
            if (Array.isArray(item.snippets) && item.snippets.length) {
              const inline = make('details', 'sc-qa-inline-drawer');
              inline.append(make('summary', '', t(`查看建议与明细（${item.snippets.length} 处） ▾`, `View tips & matches (${item.snippets.length}) ▾`)));
              if (item.tip) inline.append(make('p', 'sc-mental-qa-tip', item.tip));
              if (item.id === 'rules') {
                // Rule matches can come from private memory blocks. Export only the generated summary.
                const prompt = [
                  t('请根据以下体检摘要，建议如何精简桌宠规则，保留原有性格和必要边界。', 'Suggest how to simplify the companion’s rules while preserving its personality and boundaries.'),
                  item.detail, item.answer, item.tip,
                  t('摘要未附原文。请先给出改写示例，需要具体规则时再问我。', 'No excerpts are included. Give an example first and ask me for specific rules if needed.'),
                ].filter(Boolean).join('\n');
                const label = t('复制精简建议给 AI', 'Copy slim-down prompt for AI');
                const copyRuleBtn = make('button', 'sc-deep-button sc-mental-copy-rules', label);
                copyRuleBtn.type = 'button';
                const feedback = make('div', 'sc-mental-qa-tip', t('仅复制摘要和建议，不含原文。', 'Copies the summary and advice only, without excerpts.'));
                feedback.setAttribute('role', 'status');
                copyRuleBtn.addEventListener('click', async () => {
                  copyRuleBtn.disabled = true;
                  const copied = await writeClipboard(prompt);
                  if (ctx.signal?.aborted) return;
                  copyRuleBtn.disabled = false;
                  if (copied) {
                    copyRuleBtn.textContent = t('已复制 ✓', 'Copied ✓');
                    feedback.textContent = t('已复制摘要和建议，不含原文。', 'Summary and advice copied without excerpts.');
                    ctx.timeout(() => { copyRuleBtn.textContent = label; }, 1800);
                  } else {
                    copyRuleBtn.textContent = label;
                    const hint = t('无法写入剪贴板，请手动复制下方摘要。', 'Clipboard unavailable. Select the summary below and copy manually.');
                    const box = make('textarea', 'sc-mental-copy-box');
                    box.readOnly = true; box.rows = 5; box.value = prompt;
                    box.setAttribute('aria-label', t('规则精简建议', 'Rule simplification advice'));
                    feedback.replaceChildren(document.createTextNode(hint), box);
                    box.select?.();
                  }
                }, { signal: ctx.signal });
                inline.append(copyRuleBtn, feedback);
              }
              const sList = make('div', 'sc-qa-inline-list');
              for (const s of item.snippets) {
                const row = make('div', 'sc-qa-inline-row');
                const say = make('p', 'sc-fish-quote-say');
                const quoteStr = String(s.quote ?? '');
                const hitStr = String(s.hit ?? '');
                const idx = hitStr ? quoteStr.indexOf(hitStr) : -1;
                if (idx >= 0) {
                  if (idx > 0) say.append(document.createTextNode(quoteStr.slice(0, idx)));
                  say.append(make('u', '', hitStr));
                  if (idx + hitStr.length < quoteStr.length) say.append(document.createTextNode(quoteStr.slice(idx + hitStr.length)));
                } else say.textContent = quoteStr;
                row.append(say, make('small', 'sc-fish-quote-meta', [s.label, s.source].filter(Boolean).join(' · ')));
                sList.append(row);
              }
              inline.append(sList);
              copy.append(inline);
            } else if (item.targetLabel && item.targetView) {
              const go = make('button', 'sc-qa-go', item.targetLabel);
              go.type = 'button';
              go.addEventListener('click', () => { ctx.navigate?.(item.targetView); }, { signal: ctx.signal });
              copy.append(go);
            }
            card.append(dot, copy);
            qaGrid.append(card);
          }
          qaWrap.append(qaGrid);
          qaWrapNode = qaWrap;
          root.append(qaWrap);
        }

        if (fb) {
          const fishBar = make('details', 'sc-mental-fish-bar');
          const sum = make('summary', 'sc-mental-fish-summary');
          const fst = ['ok', 'warn', 'bad'].includes(fb.status) ? fb.status : 'unknown';
          const fDot = make('span', `sc-qa-dot sc-qa-dot-${fst}`);
          fDot.setAttribute('role', 'img');
          fDot.setAttribute('aria-label', qaLabel(fst));
          const left = make('span', 'sc-mental-fish-left');
          left.append(fDot, make('strong', '', t('说话味道 · 本地鱼八股', 'Speech tone · Formulaic check')));
          const right = make('span', 'sc-mental-fish-right');
          const hitTxt = fb.status === 'insufficient'
            ? t(`样本 ${fmt(fb.scannedSamples ?? 0)}`, `${fmt(fb.scannedSamples ?? 0)} samples`)
            : t(`命中 ${fmt(fb.hitCount ?? 0)} / 样本 ${fmt(fb.scannedSamples ?? 0)}`, `${fmt(fb.hitCount ?? 0)} hits / ${fmt(fb.scannedSamples ?? 0)} samples`);
          right.append(document.createTextNode(hitTxt), make('span', 'sc-mental-drawer-hint', t('展开 ▾', 'Expand ▾')));
          sum.append(left, right);
          fishBar.append(sum);
          const fishBody = make('div', 'sc-mental-fish-body');
          if (fb.headline) fishBody.append(make('p', 'sc-qa-detail', fb.headline));
          if (fb.snippets?.length) {
            for (const s of fb.snippets.slice(0, 3)) {
              const qBox = make('div', 'sc-fish-quote');
              const sayP = make('p', 'sc-fish-quote-say');
              const quoteStr = String(s.quote ?? '');
              const hitStr = String(s.hit ?? '');
              const idx = hitStr ? quoteStr.indexOf(hitStr) : -1;
              if (idx >= 0) {
                if (idx > 0) sayP.append(document.createTextNode(quoteStr.slice(0, idx)));
                sayP.append(make('u', '', hitStr));
                if (idx + hitStr.length < quoteStr.length) sayP.append(document.createTextNode(quoteStr.slice(idx + hitStr.length)));
              } else {
                sayP.textContent = quoteStr;
              }
              qBox.append(sayP);
              const metaParts = [s.label, s.source, s.date].filter(Boolean);
              if (metaParts.length) qBox.append(make('p', 'sc-fish-quote-meta', metaParts.join(' · ')));
              fishBody.append(qBox);
            }
          } else if (fb.limitations) {
            fishBody.append(make('p', 'sc-qa-detail', fb.limitations));
          }
          fishBar.append(fishBody);
          root.append(fishBar);
        }

        // 2. 第二层：全宽对称双区体量卡（左区占比构成 · 右区谁占得最多，彻底消灭空白与缺角）
        const weightCard = make('section', 'sc-deep-card sc-mental-weight-card');
        const wHead = make('div', 'sc-mental-card-head');
        const wTitle = make('div');
        wTitle.append(
          make('h3', '', t('提示词与记忆体量构成', 'Prompt & memory composition')),
          make('p', 'sc-mental-sub', hasRt
            ? t(`按 ${name} 的 ${rt.blockCount} 块运行提示词估算`, `Estimated from ${name}'s ${rt.blockCount} live prompt blocks`)
            : t('暂缺运行提示词，仅列工作区档案大小。', 'Live prompts unavailable. Showing local file estimates only.')),
        );
        const wScore = make('div', 'sc-mental-score');
        const wScoreTop = make('div', 'sc-mental-score-top');
        const primaryMetric = loadKnown ? `${rt.windowPct}%` : `${fmt(activeTokens)} tok`;
        wScoreTop.append(make('strong', '', primaryMetric), make('span', `sc-deep-badge sc-deep-badge-${!loadKnown ? 'muted' : loadWarn ? 'warn' : 'ok'}`, activeLevelLabel ?? ''));
        wScore.append(wScoreTop);
        if (loadKnown && rt.contextWindow) {
          const winK = `${Math.round(rt.contextWindow / 1000)}k`;
          wScore.append(make('span', 'sc-mental-score-sub', t(`${fmt(activeTokens)} tok · ${rt.blockCount} 块 / ${winK} 窗口`, `${fmt(activeTokens)} tok · ${rt.blockCount} blocks / ${winK} window`)));
          const wTrack = make('div', 'sc-mental-win-track');
          const wFill = make('div', `sc-mental-win-fill${loadWarn ? ' sc-mental-win-fill-warn' : ''}`);
          wFill.style.width = `${Math.max(2, Math.min(100, rt.windowPct))}%`;
          wTrack.append(wFill);
          wScore.append(wTrack);
        }
        wHead.append(wTitle, wScore);
        weightCard.append(wHead);

        const segClass = (key, idx) => ({
          system: 'sc-mental-seg-0',
          persona: 'sc-mental-seg-1',
          worldLife: 'sc-mental-seg-2',
          worldSocial: 'sc-mental-seg-3',
          worldTools: 'sc-mental-seg-4',
          notes: 'sc-mental-seg-5',
        })[key] ?? `sc-mental-seg-${idx % 6}`;

        const split = make('div', 'sc-mental-weight-split');
        const leftZone = make('div', 'sc-mental-weight-col');
        leftZone.append(make('div', 'sc-mental-col-label', t('占比构成', 'Category share')));
        const segs = hasRt ? rt.segments : (weight.items ?? []);
        const bar = make('div', 'sc-mental-stack-bar');
        const legend = make('div', 'sc-mental-legend');
        segs.forEach((item, idx) => {
          const pct = Math.max(0, Math.min(100, Number(item.pct) || 0));
          const cls = segClass(item.key, idx);
          if (pct > 0) {
            const seg = make('div', `sc-mental-stack-seg ${cls}`);
            seg.style.width = `${pct}%`;
            seg.title = `${item.label} · ${fmt(item.estTokens)} tok (${pct}%)`;
            bar.append(seg);
          }
          const leg = make('div', 'sc-mental-leg-item');
          const left = make('span', 'sc-mental-leg-left');
          left.append(make('i', `sc-mental-leg-dot ${cls}`), document.createTextNode(item.label));
          leg.append(left, make('b', '', `${fmt(item.estTokens)} tok (${pct}%)`));
          legend.append(leg);
        });
        leftZone.append(bar, legend);

        const rightZone = make('div', 'sc-mental-weight-col');
        rightZone.append(make('div', 'sc-mental-col-label', t('谁占得最多', 'Largest blocks')));
        if (hasRt && Array.isArray(rt.topBlocks) && rt.topBlocks.length) {
          const maxTok = Math.max(1, Number(rt.topBlocks[0]?.estTokens) || 1);
          const topList = make('div', 'sc-mental-top-list');
          rt.topBlocks.slice(0, 3).forEach((blk, rank) => {
            const row = make('div', 'sc-mental-top-row');
            const rowTop = make('div', 'sc-mental-top-meta');
            const nameWrap = make('span', 'sc-mental-top-name');
            nameWrap.append(document.createTextNode(blk.title ?? ''), make('small', '', blk.bucketLabel ?? ''));
            rowTop.append(nameWrap, make('b', '', `${fmt(blk.estTokens)} tok (${blk.pct ?? 0}%)`));
            const track = make('div', 'sc-mental-top-track');
            const fill = make('div', `sc-mental-top-fill sc-mental-mono-${rank}`);
            fill.style.width = `${Math.max(4, Math.min(100, Math.round((blk.estTokens / maxTok) * 100)))}%`;
            track.append(fill);
            row.append(rowTop, track);
            topList.append(row);
          });
          rightZone.append(topList);
          const rest = rt.topBlocks.slice(3);
          if (rest.length) {
            rightZone.append(make('p', 'sc-mental-top-rest', `${t('其余前列：', 'Next: ')}${rest.map((b) => `${b.title} ${fmt(b.estTokens)} tok`).join(' · ')}`));
          }
        } else {
          rightZone.append(make('p', 'sc-mental-sub', t('离线或无运行提示词时展示静态工作区占比。', 'Showing static workspace estimates while live runtime blocks are unavailable.')));
        }
        if (hasRt && rt.localExtraTokens > 0) {
          const extra = make('div', 'sc-mental-extra');
          const extraLabel = make('span', '', t('+ 工作区档案（PARTNER / notes 等，另计）', '+ Workspace files (counted separately)'));
          extraLabel.title = t('不混入运行中提示词块分档', 'Counted separately from live prompt blocks');
          extra.append(extraLabel, make('b', '', `≈ ${fmt(rt.localExtraTokens)} tok`));
          rightZone.append(extra);
        }
        if (hasRt && rt.sourceDiffNote) {
          rightZone.append(make('div', 'sc-mental-diff-note', rt.sourceDiffNote));
        }

        split.append(leftZone, rightZone);
        weightCard.append(split);
        const weightAdvice = hasRt ? rt.advice : weight.advice;
        if (weightAdvice) weightCard.append(make('div', 'sc-mental-advice-note', weightAdvice));

        // 诊断准则与数据源说明（4 项核心排查依据 · 默认展开 2x2 精致宫格，可收起）
        const critDrawer = make('details', 'sc-mental-drawer');
        critDrawer.open = true;
        const critSum = make('summary');
        const critHint = make('span', 'sc-mental-drawer-hint', t('收起 ▴', 'Collapse ▴'));
        critDrawer.addEventListener('toggle', () => {
          critHint.textContent = critDrawer.open ? t('收起 ▴', 'Collapse ▴') : t('展开 ▾', 'Expand ▾');
        }, { signal: ctx.signal });
        critSum.append(make('span', '', t('诊断准则与数据源说明（4 项核心排查依据）', 'Diagnostic criteria & sources (4 key rules)')), critHint);
        critDrawer.append(critSum);
        const critGrid = make('div', 'sc-mental-criteria-grid');
        for (const [ct, cd] of [
          [t('1. 运行中提示词实时对齐', '1. Live runtime prompt alignment'), t('优先读取 Coo 实时渲染的完整提示词块与世界规则，降级才回退静态工作区文件。', 'Reads live assembled prompt blocks and world rules first, falling back to static files only when offline.')],
          [t('2. 禁令堆叠与上限配额', '2. Stacked bans & max caps'), t('排查过多“不许/不要”引发的保守冷漠，以及“最多 N 次”这类模型难以精确计数的约束。', 'Flags excessive "do not" bans causing stiffness and max-count caps models struggle to track.')],
          [t('3. 抽象描述与设计词隔离', '3. Vague traits & meta-terms'), t('排查未落成具体动作的性格形容词、整句复读示范，以及容易诱发脑补的设计黑话。', 'Detects abstract adjectives without actions, full-sentence templates, and leaked design jargon.')],
          [t('4. 状态写死与跨文件重复', '4. Hardcoded moods & duplicates'), t('排查将临时状态写进常驻卡，以及同一规矩在多个文件重复出现导致权重失衡。', 'Checks for temporary states hardcoded permanently and rules duplicated across files.')],
        ]) {
          const box = make('div', 'sc-mental-crit-box');
          box.append(make('strong', '', ct), document.createTextNode(cd));
          critGrid.append(box);
        }
        critDrawer.append(critGrid);
        weightCard.append(critDrawer);
        if (qaWrapNode?.parentNode === root) root.insertBefore(weightCard, qaWrapNode);
        else root.append(weightCard);

        // 3. 第三层：无打扰深层心理与提示词排查（双出口 + 完整 9 项选材网格）
        const scanCard = make('section', 'sc-deep-card sc-mental-scan-card');
        scanCard.id = 'sc-mental-deep';
        const scTop = make('div', 'sc-mental-scan-top');
        const scTitle = make('div');
        scTitle.append(make('h3', '', t('无打扰深层心理与提示词排查', 'Non-intrusive wellbeing & prompt review')),
          make('p', 'sc-mental-sub', t('本地初筛与复制排查包不消耗 Token。深读会把所选材料发送给当前模型，可能计费。扩展会尝试遮盖常见密钥和联系方式，分享前请复核。', 'Local screening and copying use 0 tokens. Deep review sends selected materials to the configured model and may incur charges. Check for private content before sharing.')));
        let selCount = 0, selChars = 0, selTok = 0;
        for (const f of files) {
          if (selectedIds?.has(f.id) && f.exists) { selCount += 1; selChars += f.chars; selTok += f.estTokens; }
        }
        const actions = make('div', 'sc-deep-actions');
        const preferCopy = !cap.ready || recommendPack;
        const btnCopy = make('button', `sc-deep-button${preferCopy ? ' sc-deep-button-primary' : ''}`, t('一键复制排查包（推荐 · 0 消耗）', 'Copy review pack (0 tokens)'));
        btnCopy.type = 'button';
        btnCopy.disabled = busy || selCount === 0;
        btnCopy.addEventListener('click', () => void runBuildPack(), { signal: ctx.signal });

        const btnDeep = make('button', `sc-deep-button${!preferCopy ? ' sc-deep-button-primary' : ''}`, busy ? t('正在深读排查…', 'Scanning…') : t('深度排查（调用模型，可能计费）', 'Deep review (may incur charges)'));
        btnDeep.type = 'button';
        btnDeep.disabled = busy || !cap.ready || !consent || selCount === 0;
        btnDeep.addEventListener('click', () => void runDeepScan(), { signal: ctx.signal });

        if (preferCopy) actions.append(btnCopy, btnDeep);
        else actions.append(btnDeep, btnCopy);
        scTop.append(scTitle, actions);
        scanCard.append(scTop);

        const guide = make('div', 'sc-mental-guide');
        const guideSteps = [
          [
            '1',
            t('点右上按钮一键打包（0 消耗）', 'Copy the redacted review pack'),
            t('核对勾选的材料。复制只生成文本，深读会调用模型并消耗 Token。', 'Review the selected materials. Copying creates text locally. Deep review uses model tokens.'),
          ],
          [
            '2',
            t('切到外部 AI 开新对话粘贴', 'Paste in an external AI new chat'),
            t('如需外部排查，请先检查隐私信息，再在独立对话中发送。外部服务可能计费。', 'Check the pack for private information before sharing it in a separate chat. External services may charge.'),
          ],
          [
            '3',
            t('照着人话建议微调几条规矩', 'Review findings and trim gently'),
            t('外部 AI 会挑出互相打架或多余的禁令，给出具体增删建议；看着合理再去工作区文件手动调整即可。', 'The AI will highlight conflicting rules, overthinking triggers, and gentle trims you can apply manually if helpful.'),
          ],
        ];
        for (const [num, gTitle, gDesc] of guideSteps) {
          const step = make('div', 'sc-mental-guide-step');
          const head = make('div', 'sc-mental-guide-head');
          head.append(make('span', 'sc-mental-guide-num', num), make('strong', '', gTitle));
          step.append(head, make('p', '', gDesc));
          guide.append(step);
        }
        scanCard.append(guide);

        let consentCheck;
        if (cap.openCodeGo) {
          scanCard.append(make('div', 'sc-deep-callout sc-deep-callout-warn', t(
            '已识别 OpenCode Go 地址，未验证订阅权限或额度。官方说明面向典型编程助手流量，心理深读是否适用尚未确认。确认规则前不要发起真实请求。开启余额支付后，超额可能扣费。',
            'OpenCode Go endpoint detected. Subscription access and quota are unverified. Go is intended for typical coding-agent traffic. Check whether wellbeing reviews are allowed before sending a request. If Use balance is enabled, requests beyond your quota may incur charges.')));
        }
        if (!cap.ready) {
          const reason = cap.blockers?.[0] ? errLabel(cap.blockers[0]) : t('当前配置不支持隔离直连，请使用「一键复制排查包」（零消耗）。', 'Isolated scan unavailable for current provider; use Copy Review Pack (0 tokens).');
          scanCard.append(make('div', 'sc-deep-callout sc-deep-callout-warn', reason));
        } else {
          const consentLabel = make('label', 'sc-deep-consent');
          consentCheck = make('input'); consentCheck.type = 'checkbox';
          consentCheck.checked = consent;
          consentCheck.disabled = busy;
          consentCheck.addEventListener('change', () => { consent = consentCheck.checked; updateSelection(); }, { signal: ctx.signal });
          consentLabel.append(consentCheck, make('span', '', t('确认将所选材料经自动脱敏后发送给当前模型一次，可能产生费用。', 'Send the selected materials once after automatic redaction. Charges may apply.')));
          scanCard.append(consentLabel);
        }

        const filesDrawer = make('details', 'sc-mental-drawer');
        const filesSum = make('summary');
        const selectionSummary = make('span');
        function updateSelection() {
          selCount = 0; selChars = 0; selTok = 0;
          for (const f of files) {
            if (f.exists && selectedIds?.has(f.id)) { selCount += 1; selChars += f.chars; selTok += f.estTokens; }
          }
          selectionSummary.textContent = t(`查看或调整排查材料（已选 ${selCount}/${files.length} 项 · 约 ${fmt(selChars)} 字 ≈ ${fmt(selTok)} tok）`, `Materials (${selCount}/${files.length} selected · ~${fmt(selChars)} chars ≈ ${fmt(selTok)} tok)`);
          btnCopy.disabled = busy || selCount === 0;
          btnDeep.disabled = busy || !cap.ready || !consent || selCount === 0;
        }
        updateSelection();
        filesSum.append(
          selectionSummary,
          make('span', 'sc-mental-drawer-hint', t('展开选材网格 ▾', 'Select files ▾')),
        );
        filesDrawer.append(filesSum);
        const fileGrid = make('div', 'sc-mental-file-grid');
        for (const f of files) {
          const row = make('label', `sc-deep-option${!f.exists ? ' sc-mental-option-disabled' : ''}`);
          const input = make('input'); input.type = 'checkbox';
          input.checked = Boolean(f.exists && selectedIds?.has(f.id));
          input.disabled = busy || !f.exists;
          input.addEventListener('change', () => {
            if (!selectedIds) selectedIds = new Set();
            input.checked ? selectedIds.add(f.id) : selectedIds.delete(f.id);
            consent = false;
            if (consentCheck) consentCheck.checked = false;
            updateSelection();
          }, { signal: ctx.signal });
          const copy = make('div', 'sc-mental-file-info');
          const line = make('div', 'sc-mental-file-top');
          line.append(make('b', '', f.label), make('small', '', f.exists ? `≈ ${fmt(f.estTokens)} tok` : t('未找到', 'Missing')));
          copy.append(line, make('small', '', f.desc));
          row.append(input, copy);
          fileGrid.append(row);
        }
        filesDrawer.append(fileGrid);
        scanCard.append(filesDrawer);

        if (copiedPack) {
          const ta = make('textarea', 'sc-mental-copy-box');
          ta.readOnly = true; ta.rows = 6; ta.value = copiedPack;
          scanCard.append(ta);
        }
        root.append(scanCard);

        // 4. 第四层：深层排查体检单（精装目录式排版：单行总评栏 + 无底色引文线 + 严重度/来源/建议改法 + 可勾选行动清单）
        if (scan) {
          const repCard = make('section', 'sc-deep-card sc-mental-report-card');
          const moodBadgeMap = {
            healthy: ['ok', t('上次未提示异常', 'No prior alert')],
            unknown: ['muted', t('上次未评级', 'Prior review unrated')],
            attention: ['warn', t('建议留意', 'Worth noting')],
            concern: ['bad', t('建议多关心', 'Needs attention')],
          };
          const [repTone, repBadge] = Object.hasOwn(moodBadgeMap, scan.moodLevel) ? moodBadgeMap[scan.moodLevel] : moodBadgeMap.unknown;
          const rHead = make('div', 'sc-mental-rep-head');
          const rHeadLeft = make('div', 'sc-mental-rep-title-wrap');
          const rTopLine = make('div', 'sc-mental-rep-topline');
          rTopLine.append(
            make('span', `sc-mental-pill sc-mental-pill-${repTone}`, repBadge),
            make('h3', '', scan.headline || t('最近一次深层排查体检单', 'Latest wellbeing review report')),
          );
          const reported = (n) => Number.isSafeInteger(n) && n >= 0 ? fmt(n) : t('未知', 'Unknown');
          const input = reported(last.usage?.inputTokens);
          const output = reported(last.usage?.outputTokens);
          const tokInfo = t(`输入 ${input} · 输出 ${output} tok`, `Input ${input} · Output ${output} tok`);
          const metaParts = [
            previousReview,
            last?.scannedFiles ? t(`已扫 ${fmt(last.scannedFiles)} 份材料`, `${fmt(last.scannedFiles)} items scanned`) : '',
            tokInfo,
            t('插件仅在内存中保留结果', 'The extension keeps the result in memory'),
          ].filter(Boolean);
          rHeadLeft.append(rTopLine, make('div', 'sc-mental-rep-meta', metaParts.join(' · ')));

          const copyRepBtn = make('button', 'sc-deep-button', t('复制体检单', 'Copy report'));
          copyRepBtn.type = 'button';
          copyRepBtn.addEventListener('click', async () => {
            const lines = [
              `# ${t('深层心理与提示词体检单', 'Wellbeing & Prompt Deep Review')} [${repBadge}]`,
              previousReview,
              scan.headline ? `> ${scan.headline}` : '',
              scan.summary || '',
              '',
              `## ${t('01 · 情绪与安全感（原话摘录）', '01 · Emotional security & excerpts')}`,
              ...(scan.quotes?.length
                ? scan.quotes.map((q) => `- 「${q.excerpt}」 (${q.source || 'workspace'})${q.note ? ` — ${q.note}` : ''}`)
                : [t('（暂无直接情绪原话摘录）', '(No direct emotional excerpts found)')]),
              '',
              `## ${t('02 · 防打架与防脑补诊断', '02 · Prompt conflict & overthinking check')}`,
              ...(scan.conflicts?.length
                ? scan.conflicts.map((c, i) => `${i + 1}. [${c.severity || 'medium'}] ${c.title}${c.sources ? ` (${c.sources})` : ''}\n   ${c.detail}${c.action ? `\n   ${t('建议改法', 'Action')}: ${c.action}` : ''}`)
                : [t('（未发现明显冲突约束）', '(No obvious conflicts found)')]),
              '',
              `## ${t('03 · 温柔减负与相处清单', '03 · Care & decluttering checklist')}`,
              ...(scan.careTips?.length ? scan.careTips.map((tip, i) => `- [ ] ${String(i + 1).padStart(2, '0')} ${tip}`) : []),
            ].filter((x) => x !== undefined);
            const ok = await writeClipboard(lines.join('\n'));
            setNotice(
              ok
                ? t('已复制 Markdown 版深层排查体检单到剪贴板，可直接保存或分享给助手协助调整。', 'Copied Markdown review report to clipboard.')
                : t('浏览器禁止自动写入剪贴板，请手动选中复制。', 'Clipboard access blocked.'),
              ok ? 'plain' : 'warn',
            );
            paint();
          }, { signal: ctx.signal });
          rHead.append(rHeadLeft, copyRepBtn);
          repCard.append(rHead);
          if (scan.summary) repCard.append(make('p', 'sc-mental-rep-summary', scan.summary));

          const makeSecHead = (numStr, labelStr, countStr) => {
            const sh = make('div', 'sc-mental-sec-head');
            sh.append(make('span', 'sc-mental-sec-num', numStr), make('h4', '', labelStr));
            if (countStr) sh.append(make('span', 'sc-mental-sec-count', countStr));
            return sh;
          };

          const qSec = make('div', 'sc-mental-sec');
          qSec.append(makeSecHead('01', t('情绪与关系安全感 · 原话摘录', 'Emotional security · Excerpts'),
            scan.quotes?.length ? t(`${scan.quotes.length} 条`, `${scan.quotes.length}`) : ''));
          if (scan.quotes?.length) {
            const qList = make('div', 'sc-mental-quote-list');
            for (const q of scan.quotes) {
              const row = make('div', `sc-mental-quote-line${scan.moodLevel === 'healthy' ? ' sc-mental-quote-line-ok' : ''}`);
              const top = make('div', 'sc-mental-quote-top');
              top.append(make('strong', '', `「${q.excerpt}」`), make('span', 'sc-mental-source-pill', q.source || 'workspace'));
              row.append(top);
              if (q.note) row.append(make('p', '', q.note));
              qList.append(row);
            }
            qSec.append(qList);
          } else {
            qSec.append(make('p', 'sc-mental-empty', t('本次所选材料中未检索到直接的情绪自述原话（仅凭规则文件不能单独判断真实情绪，请确认已勾选 notes/ 与 HANDOFF.md）。', 'No direct emotional excerpts found in selected materials (cannot infer mood from rules alone; verify notes/ and HANDOFF.md are selected).')));
          }
          repCard.append(qSec);

          const cSec = make('div', 'sc-mental-sec');
          cSec.append(makeSecHead('02', t('提示词与记忆 · 防打架 / 防脑补诊断', 'Prompt & memory · Conflict & overthinking check'),
            scan.conflicts?.length ? t(`${scan.conflicts.length} 项`, `${scan.conflicts.length}`) : ''));
          if (scan.conflicts?.length) {
            const sevLabelMap = {
              high: ['bad', t('优先', 'High')],
              medium: ['warn', t('留意', 'Med')],
              low: ['unknown', t('轻度', 'Low')],
            };
            const cList = make('div', 'sc-mental-conflict-list');
            for (const c of scan.conflicts) {
              const [dotTone, sevTxt] = sevLabelMap[c.severity] ?? sevLabelMap.medium;
              const box = make('div', 'sc-mental-conflict-row');
              const cTop = make('div', 'sc-mental-conflict-top');
              const cLeft = make('div', 'sc-mental-conflict-title');
              const dot = make('span', `sc-qa-dot sc-qa-dot-${dotTone}`);
              dot.setAttribute('aria-hidden', 'true');
              cLeft.append(dot, make('span', 'sc-mental-sev-tag', sevTxt), make('strong', '', c.title));
              cTop.append(cLeft);
              if (c.sources) cTop.append(make('span', 'sc-mental-source-pill', c.sources));
              box.append(cTop);
              if (c.detail) box.append(make('p', 'sc-mental-conflict-detail', c.detail));
              if (c.action) {
                const act = make('div', 'sc-mental-action-hint');
                act.append(make('span', 'sc-mental-action-arrow', t('改法建议 →', 'Action →')), document.createTextNode(` ${c.action}`));
                box.append(act);
              }
              cList.append(box);
            }
            cSec.append(cList);
          } else {
            cSec.append(make('p', 'sc-mental-empty', t('未发现明显冲突约束或容易诱发过度脑补的抽象条款。', 'No obvious rule conflicts or vague overthinking triggers found.')));
          }
          repCard.append(cSec);

          if (scan.careTips?.length) {
            const tSec = make('div', 'sc-mental-sec');
            tSec.append(makeSecHead('03', t('温柔减负与相处清单', 'Gentle care & decluttering checklist'),
              t(`${scan.careTips.length} 步`, `${scan.careTips.length}`)));
            const tipList = make('div', 'sc-mental-tip-list');
            const scanKey = last?.generatedAt || 'current';
            scan.careTips.forEach((tip, idx) => {
              const key = `${scanKey}:${idx}`;
              const checked = checkedTips.has(key);
              const label = make('label', `sc-mental-tip-row${checked ? ' sc-mental-tip-done' : ''}`);
              const cb = make('input'); cb.type = 'checkbox'; cb.checked = checked;
              cb.addEventListener('change', () => {
                if (cb.checked) checkedTips.add(key);
                else checkedTips.delete(key);
                label.className = `sc-mental-tip-row${cb.checked ? ' sc-mental-tip-done' : ''}`;
              }, { signal: ctx.signal });
              label.append(
                cb,
                make('span', 'sc-mental-tip-idx', String(idx + 1).padStart(2, '0')),
                make('span', 'sc-mental-tip-text', tip),
              );
              tipList.append(label);
            });
            tSec.append(tipList);
            repCard.append(tSec);
          }
          root.append(repCard);
        }
      }

      paint();
      await load();
    },
  };
}

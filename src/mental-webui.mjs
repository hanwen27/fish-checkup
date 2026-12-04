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
          'provider-key-unavailable': t('当前提供方缺少可用 API 密钥，暂无法本机直连（可使用复制排查包）。', 'Provider API key missing for isolated scan (you can copy the review pack).'),
          'reservation-or-context-unavailable': t('所选文件合计超出当前模型上下文预算，请取消勾选部分可选文件后再试。', 'Selected files exceed current model context budget. Uncheck some optional files and retry.'),
          timeout: t('请求超时，已自动中止；不会写入任何记忆。', 'Request timed out and aborted safely; nothing was written.'),
          'request-failed': detail ? t(`接口请求失败（${detail}）`, `Request failed (${detail})`) : t('模型接口调用失败，可用复制排查包替代。', 'Model request failed. You can copy the review pack instead.'),
          'empty-content-reasoning': detail || t('模型把输出额度耗在了思考过程，未写出正文（可减少勾选材料，或改用「一键复制无打扰排查包」）。', 'Model spent output budget on reasoning without returning JSON text. Try fewer files or Copy Review Pack.'),
          'empty-response': detail || t('模型返回了空内容，建议改用「一键复制无打扰排查包」。', 'Model returned an empty response. Try Copy Review Pack instead.'),
          'invalid-json': detail ? t(`模型返回格式未对齐 JSON（${detail}），可用复制排查包替代。`, `Model output was not valid JSON (${detail}). Try Copy Review Pack.`) : t('模型返回格式异常，可用复制排查包替代。', 'Model output was not valid JSON. Try Copy Review Pack.'),
          'scan-failed': detail ? t(`隔离深读未能完成（${detail}），可用复制排查包替代。`, `Isolated scan failed (${detail}). You can copy the review pack instead.`) : t('隔离深读未能完成，可用「一键复制无打扰排查包」替代。', 'Isolated scan failed. You can copy the review pack instead.'),
        };
        const fallback = detail ? t(`操作未完成（${code || '未知状态'}：${detail}）`, `Operation could not complete (${code || 'unknown'}: ${detail})`) : t(`操作未完成（${code || '未知状态'}）`, `Operation could not complete (${code || 'unknown'})`);
        return map[code] ?? fallback;
      };

      const pulseSvg = () => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 48 48');
        svg.setAttribute('fill', 'none');
        const heart = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        heart.setAttribute('d', 'M24 40s-13.5-8.2-13.5-18.2c0-4.6 3.5-8.3 8-8.3 2.5 0 4.8 1.2 5.5 3.1.7-1.9 3-3.1 5.5-3.1 4.5 0 8 3.7 8 8.3C37.5 31.8 24 40 24 40Z');
        heart.setAttribute('fill', 'currentColor');
        heart.setAttribute('fill-opacity', '0.10');
        heart.setAttribute('stroke', 'currentColor');
        heart.setAttribute('stroke-width', '2');
        heart.setAttribute('stroke-linejoin', 'round');
        const wave = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        wave.setAttribute('d', 'M12.5 23.5h5.2l2.3-4.8 3.6 9.2 3.1-6.4 2.1 2h6.7');
        wave.setAttribute('stroke', 'currentColor');
        wave.setAttribute('stroke-width', '2.1');
        wave.setAttribute('stroke-linecap', 'round');
        wave.setAttribute('stroke-linejoin', 'round');
        svg.append(heart, wave);
        return svg;
      };

      async function load() {
        try {
          const [ov, st] = await Promise.all([
            ctx.invoke('mentalOverview', [zh ? 'zh' : 'en']),
            ctx.invoke('mentalStatus', []),
          ]);
          if (ov?.ok) overview = ov;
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
          let copied = false;
          try {
            if (globalThis.navigator?.clipboard?.writeText) {
              await globalThis.navigator.clipboard.writeText(res.packText);
              copied = true;
            }
          } catch {}
          if (!copied && typeof document.execCommand === 'function') {
            try {
              const ta = make('textarea');
              ta.value = res.packText;
              ta.style.position = 'fixed'; ta.style.opacity = '0';
              document.body?.append?.(ta);
              ta.select?.();
              copied = document.execCommand('copy');
              ta.remove?.();
            } catch {}
          }
          if (copied) {
            setNotice(t(`已复制无打扰排查包（${res.fileCount} 份材料 · 约 ${fmt(res.estTokens)} tok，零模型消耗），可直接粘贴给外部 AI。`, `Copied review pack (${res.fileCount} items · ~${fmt(res.estTokens)} tok, 0 tokens consumed).`), 'plain');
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
        busy = true; notice = ''; copiedPack = ''; recommendPack = false; paint();
        try {
          const res = await ctx.invoke('mentalDeepScan', [{ selectedIds: ids, accepted: true, language: zh ? 'zh' : 'en' }]);
          if (!res?.ok) {
            if (['empty-content-reasoning', 'invalid-json', 'empty-response', 'provider-protocol-unsupported'].includes(res?.error)) recommendPack = true;
            setNotice(errLabel(res?.error, res?.detail), 'warn');
            return;
          }
          status = { ok: true, busy: false, lastResult: res };
          setNotice(t('单次隔离深读完成；所有原话与结论已自动脱敏且不写入任何记忆。', 'Isolated wellbeing review completed safely with redaction and zero disk persistence.'), 'plain');
        } catch {
          recommendPack = true;
          setNotice(t('本机隔离深读未能完成，可点击「一键复制无打扰排查包」交给外部 AI。', 'Isolated scan failed; you can copy the review pack instead.'), 'warn');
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
        const hasRt = Boolean(rt.available && Array.isArray(rt.segments) && rt.segments.length);
        const activeTokens = hasRt ? rt.totalEstTokens : weight.totalEstTokens;
        const activeLevel = hasRt ? rt.level : weight.level;
        const activeLevelLabel = hasRt ? rt.levelLabel : weight.levelLabel;
        const name = overview.companionName || 'Coo';
        const hasMoodData = Number(rhythm.moodRecords ?? 0) > 0;

        // 1. 第一层：主结论舞台（心电图标 + 直白结论 + 清晰解释）
        let isWarn = activeLevel === 'heavy';
        let eyeTxt = hasMoodData ? t('✓ 本地初筛已就绪', '✓ Local overview ready') : t('● 情绪样本暂缺 · 仅展示体量初筛', '● Mood samples absent · load overview only');
        let headlineTxt = hasMoodData
          ? t('近期情绪记录与体量初筛处于舒适区间', 'Mood logs and prompt load look comfortable')
          : t(`本地情绪标注为 0 条，仅凭体量暂不能判断 ${name} 的真实情绪`, `0 mood logs found; cannot infer ${name}'s real mood from load alone`);
        let descTxt = hasMoodData
          ? t(`本页基于本地只读扫描汇总 ${name} 的情绪记录、近期日记与运行提示词体量，不会打扰主会话，也不会写入持久记忆。`, `Read-only overview of ${name}'s mood logs, recent notes, and active prompts. Never interrupts main chat or writes persistent memory.`)
          : t(`目前本地记忆里还没有情绪轨迹标注（0 条），无法直接得出情绪结论。建议勾选下方「近期日记 + 交接记录」做一次深读或复制排查包核实原文。`, `No mood log entries exist locally yet (0 entries), so emotional state cannot be concluded. Run a review with recent notes and handoffs below.`);
        if (scan) {
          const moodMap = {
            healthy: [false, t('✓ 状态舒展健康', '✓ Feeling comfortable')],
            attention: [true, t('● 发现值得留意的规则或情绪信号', '● Mild signals worth attention')],
            concern: [true, t('● 发现需要调整的冲突或压力信号', '● Signals worth addressing')],
          };
          const picked = moodMap[scan.moodLevel] ?? moodMap.attention;
          isWarn = picked[0]; eyeTxt = picked[1];
          if (scan.headline) headlineTxt = scan.headline;
          if (scan.summary) descTxt = scan.summary;
        } else if (activeLevel === 'heavy') {
          eyeTxt = t('● 提示词与前缀体量偏重', '● Prompt & prefix load heavy');
          headlineTxt = hasRt
            ? t(`运行中提示词合计 ${rt.blockCount} 块（约 ${fmt(activeTokens)} tok），建议排查冗余规则`, `Active prompts total ${rt.blockCount} blocks (~${fmt(activeTokens)} tok); consider trimming`)
            : t(`常驻工作区材料约 ${fmt(activeTokens)} tok，体量偏重`, `Workspace load ~${fmt(activeTokens)} tok (heavy)`);
          descTxt = t('过长或互相冲突的前缀容易引发记忆遗失与过度自我约束，建议通过下方排查包或本机深读定位冗余项。', 'Heavy or conflicting prompts can cause memory slips and over-caution. Run a review below to locate redundant blocks.');
        } else if (activeLevel === 'moderate') {
          eyeTxt = t('● 体量适中 · 可按需深读', '● Moderate load');
          headlineTxt = hasRt
            ? t(`运行中提示词共 ${rt.blockCount} 块（约 ${fmt(activeTokens)} tok），整体适中`, `Active prompts: ${rt.blockCount} blocks (~${fmt(activeTokens)} tok)`)
            : t(`工作区材料约 ${fmt(activeTokens)} tok，体量适中`, `Workspace load ~${fmt(activeTokens)} tok (moderate)`);
        }

        const stage = make('section', `sc-mental-stage${isWarn ? ' sc-mental-stage-warn' : ''}`);
        const stTop = make('div', 'sc-mental-stage-top');
        const stLeft = make('div', 'sc-mental-stage-left');
        const orb = make('div', 'sc-mental-orb');
        orb.setAttribute('aria-hidden', 'true');
        orb.append(pulseSvg());
        const stCopy = make('div', 'sc-mental-stage-copy');
        stCopy.append(make('div', 'sc-mental-eyebrow', eyeTxt), make('h2', '', headlineTxt), make('p', 'sc-mental-stage-desc', descTxt));
        stLeft.append(orb, stCopy);
        const refreshBtn = make('button', 'sc-deep-button', t('刷新初筛', 'Refresh'));
        refreshBtn.type = 'button'; refreshBtn.disabled = busy;
        refreshBtn.addEventListener('click', () => void load(), { signal: ctx.signal });
        stTop.append(stLeft, refreshBtn);

        const stStats = make('div', 'sc-mental-stage-stats');
        stStats.append(
          make('span', 'sc-deep-chip', hasRt
            ? t(`运行提示词 · ${rt.blockCount} 块 / ${fmt(activeTokens)} tok（${activeLevelLabel}）`, `Runtime prompts · ${rt.blockCount} blocks / ${fmt(activeTokens)} tok (${activeLevelLabel})`)
            : t(`工作区估算 · ${fmt(activeTokens)} tok（${activeLevelLabel ?? ''}）`, `Workspace est. · ${fmt(activeTokens)} tok (${activeLevelLabel ?? ''})`)),
          make('span', 'sc-deep-chip', t(`情绪样本 · ${fmt(rhythm.moodRecords ?? 0)} 条`, `Mood logs · ${fmt(rhythm.moodRecords ?? 0)}`)),
          make('span', 'sc-deep-chip', cap.ready ? t(`深读通道 · ${cap.model ?? '就绪'}`, `Scan model · ${cap.model ?? 'Ready'}`) : t('深读通道 · 推荐复制排查包', 'Scan · Copy pack ready')),
        );
        stage.append(stTop, stStats);
        root.append(stage);

        if (notice) root.append(make('div', `sc-deep-callout${noticeTone === 'warn' ? ' sc-deep-callout-warn' : ''}`, notice));

        // 2. 第二层：左栏（体量构成积木条 + 诊断准则） + 右栏（近期状态初筛）
        const grid = make('div', 'sc-mental-grid');
        const weightCard = make('section', 'sc-deep-card sc-mental-span-7');
        const wHead = make('div', 'sc-mental-card-head');
        const wTitle = make('div');
        wTitle.append(
          make('h3', '', t('提示词与记忆体量构成', 'Prompt & memory composition')),
          make('p', 'sc-mental-sub', hasRt
            ? t(`已对齐 ${name} 运行中 ${rt.blockCount} 块完整提示词，直观对比各部分占比`, `Aligned with ${name}'s ${rt.blockCount} live runtime prompt blocks`)
            : t('基于本地工作区材料只读估算（零 Token），看清是谁撑胖了前缀', 'Local read-only estimate (0 tokens) showing what fills context')),
        );
        const wScore = make('div', 'sc-mental-score');
        wScore.append(make('strong', '', `${fmt(activeTokens)} tok`), make('span', `sc-deep-badge sc-deep-badge-${activeLevel === 'heavy' ? 'warn' : 'ok'}`, activeLevelLabel ?? ''));
        wHead.append(wTitle, wScore);
        weightCard.append(wHead);

        const segs = hasRt ? rt.segments : (weight.items ?? []);
        const bar = make('div', 'sc-mental-stack-bar');
        const legend = make('div', 'sc-mental-legend');
        segs.forEach((item, idx) => {
          const pct = Math.max(0, Math.min(100, Number(item.pct) || 0));
          const cls = `sc-mental-seg-${idx % 5}`;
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
        weightCard.append(bar, legend);

        // 诊断准则与数据源说明（渐进式专业依据）
        const critDrawer = make('details', 'sc-mental-drawer');
        const critSum = make('summary');
        critSum.append(make('span', '', t('诊断准则与数据源说明（4 项核心排查依据）', 'Diagnostic criteria & data sources')), make('span', 'sc-mental-drawer-hint', t('展开详情 ▾', 'Details ▾')));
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

        // 右栏：近期状态初筛（零 Token）
        const rhythmCard = make('section', 'sc-deep-card sc-mental-span-5 sc-mental-rhythm');
        rhythmCard.append(make('h3', '', t('近期状态初筛（零 Token）', 'Recent rhythm check (0 tokens)')),
          make('p', 'sc-mental-sub', t('基于本地工作区与近窗口只读统计', 'Read-only stats from local workspace & recent logs')));
        const rList = make('div', 'sc-mental-rhythm-list');
        const newestTxt = rhythm.newestNoteAt ? new Date(rhythm.newestNoteAt).toLocaleDateString(zh ? 'zh-CN' : 'en-US') : t('暂无近期笔记', 'No recent notes');
        for (const [k, sDesc, v] of [
          [t('情绪标注样本', 'Emotion entries'), t('来自本地记忆情绪轨迹记录', 'From local memory emotion logs'), rhythm.moodRecords ? t(`${fmt(rhythm.moodRecords)} 条`, `${fmt(rhythm.moodRecords)}`) : t('暂无标注', 'None')],
          [t('记忆决策记录', 'Decision entries'), t('来自本地记忆决策日志', 'From local memory decision logs'), rhythm.decisionRecords ? t(`${fmt(rhythm.decisionRecords)} 条`, `${fmt(rhythm.decisionRecords)}`) : t('暂无记录', 'None')],
          [t('近期笔记活跃度', 'Recent notes'), t(`最近更新：${newestTxt}`, `Latest: ${newestTxt}`), rhythm.notesActive ? t(`已扫 ${fmt(rhythm.notesActive)} 篇`, `${fmt(rhythm.notesActive)} notes`) : t('未发现', 'None')],
        ]) {
          const item = make('div', 'sc-mental-rhythm-item');
          const left = make('div'); left.append(make('span', 'sc-mental-rhythm-k', k), make('small', '', sDesc));
          item.append(left, make('b', '', v));
          rList.append(item);
        }
        rhythmCard.append(rList, make('p', 'sc-deep-footnote', t('本地初筛只报客观事实；要查看原话线索与规则冲突，请使用下方无打扰深层排查。', 'Local metrics report facts only. Use non-intrusive deep review below for quotes and rule conflicts.')));
        grid.append(weightCard, rhythmCard);
        root.append(grid);

        // 3. 第三层：无打扰深层心理与提示词排查（双出口 + 完整 9 项选材网格）
        const scanCard = make('section', 'sc-deep-card sc-mental-scan-card');
        const scHead = make('div', 'sc-mental-card-head');
        const scTitle = make('div');
        scTitle.append(make('h3', '', t('无打扰深层心理与提示词排查（双出口）', 'Non-intrusive wellbeing & prompt review (dual mode)')),
          make('p', 'sc-mental-sub', t('已内置《人设维护清单》5 维审阅提示词并自动脱敏密钥/手机号；可本机单次深读，或零消耗复制排查包交给外部 AI。', 'Includes 5-dimension prompt audit rules and automatic secret redaction. Run locally or copy pack for external AI.')));
        let selCount = 0, selChars = 0, selTok = 0;
        for (const f of files) {
          if (selectedIds?.has(f.id) && f.exists) { selCount += 1; selChars += f.chars; selTok += f.estTokens; }
        }
        scHead.append(scTitle, make('span', 'sc-deep-chip', t(`已选 ${selCount} 项 · 约 ${fmt(selChars)} 字（≈ ${fmt(selTok)} tok）`, `Selected ${selCount} · ~${fmt(selChars)} chars (~${fmt(selTok)} tok)`)));
        scanCard.append(scHead);

        const filesDrawer = make('details', 'sc-mental-drawer');
        const filesSum = make('summary');
        filesSum.append(
          make('span', '', t(`查看或调整排查材料（共 ${files.length} 项可选 · 默认已勾选核心运行块与记忆）`, `Inspect or select materials (${files.length} items)`)),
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
            paint();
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

        if (!cap.ready) {
          const reason = cap.blockers?.[0] ? errLabel(cap.blockers[0]) : t('当前配置不支持隔离直连，请使用下方「一键复制无打扰排查包」（零消耗）。', 'Isolated model call unavailable for current provider; use Copy Review Pack below (0 tokens).');
          scanCard.append(make('div', 'sc-deep-callout sc-deep-callout-warn', reason));
        }

        const consentLabel = make('label', 'sc-deep-consent');
        const consentCheck = make('input'); consentCheck.type = 'checkbox';
        consentCheck.checked = consent;
        consentCheck.disabled = busy || !cap.ready;
        consentCheck.addEventListener('change', () => { consent = consentCheck.checked; paint(); }, { signal: ctx.signal });
        consentLabel.append(consentCheck, make('span', '', t('我已知晓「本机隔离深读」会把勾选材料的脱敏内容作为单次独立请求发给当前模型并消耗少量 Token（绝不落盘）；若用「复制排查包」则完全不发请求、零消耗。', 'I understand Isolated Scan sends redacted selected items as a single isolated request (never saved to disk); Copy Pack consumes 0 tokens.')));

        const actions = make('div', 'sc-deep-actions');
        const preferCopy = !cap.ready || recommendPack;
        const btnDeep = make('button', `sc-deep-button${!preferCopy ? ' sc-deep-button-primary' : ''}`, busy ? t('正在深读排查…', 'Scanning…') : t('开始本机隔离深读（单次请求）', 'Run isolated wellbeing scan'));
        btnDeep.type = 'button';
        btnDeep.disabled = busy || !cap.ready || !consent || selCount === 0;
        btnDeep.addEventListener('click', () => void runDeepScan(), { signal: ctx.signal });

        const btnCopy = make('button', `sc-deep-button${preferCopy ? ' sc-deep-button-primary' : ''}`, t('一键复制无打扰排查包（零 Token · 外部 AI 可用）', 'Copy non-intrusive review pack (0 tokens)'));
        btnCopy.type = 'button';
        btnCopy.disabled = busy || selCount === 0;
        btnCopy.addEventListener('click', () => void runBuildPack(), { signal: ctx.signal });

        actions.append(btnDeep, btnCopy);
        scanCard.append(consentLabel, actions);

        if (copiedPack) {
          const ta = make('textarea', 'sc-mental-copy-box');
          ta.readOnly = true; ta.rows = 6; ta.value = copiedPack;
          scanCard.append(ta);
        }
        root.append(scanCard);

        // 4. 第四层：深层排查体检单（仅内存保留本次脱敏结果）
        if (scan) {
          const repCard = make('section', 'sc-deep-card sc-mental-report-card');
          const rHead = make('div', 'sc-mental-card-head');
          rHead.append(make('h3', '', t('最近一次深层排查体检单', 'Latest wellbeing review report')),
            make('span', 'sc-mental-sub', t('仅呈现原话证据与调整建议 · 绝不自动修改文件', 'Shows redacted quotes & suggestions only · never edits files')));
          repCard.append(rHead);

          const qSec = make('div', 'sc-mental-sec');
          qSec.append(make('h4', '', t('一、情绪与关系安全感（原话摘录）', '1. Emotional security & direct excerpts')));
          if (scan.quotes?.length) {
            for (const q of scan.quotes) {
              const barQ = make('div', `sc-mental-quote${scan.moodLevel === 'healthy' ? ' sc-mental-quote-ok' : ''}`);
              const top = make('div', 'sc-mental-quote-top');
              top.append(make('strong', '', q.excerpt), make('small', '', q.source || 'workspace'));
              barQ.append(top);
              if (q.note) barQ.append(make('p', '', q.note));
              qSec.append(barQ);
            }
          } else {
            qSec.append(make('p', 'sc-mental-empty', t('本次所选材料中未检索到直接的情绪自述原话（仅凭当前材料不能单独判断真实情绪，请确认已勾选近期日记与交接记录）。', 'No direct emotional excerpts found in selected materials (cannot conclude emotional state without note/handoff evidence).')));
          }
          repCard.append(qSec);

          const cSec = make('div', 'sc-mental-sec');
          cSec.append(make('h4', '', t('二、提示词与记忆「防打架 / 防脑补」排查', '2. Prompt conflict & overthinking check')));
          if (scan.conflicts?.length) {
            for (const c of scan.conflicts) {
              const box = make('div', 'sc-mental-conflict');
              box.append(make('strong', '', c.title), make('p', '', c.detail));
              cSec.append(box);
            }
          } else {
            cSec.append(make('p', 'sc-mental-empty', t('未发现明显冲突约束或容易诱发过度脑补的抽象条款。', 'No obvious rule conflicts or vague overthinking triggers found.')));
          }
          repCard.append(cSec);

          if (scan.careTips?.length) {
            const tSec = make('div', 'sc-mental-sec');
            tSec.append(make('h4', '', t('三、给主人的相处与减负建议', '3. Practical care & decluttering suggestions')));
            const ul = make('ul', 'sc-mental-tips');
            for (const tip of scan.careTips) ul.append(make('li', '', tip));
            tSec.append(ul);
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

/**
 * 报告装配：把采集快照 + 判分结果拼成面板要用的一份数据。
 * 纯函数。不做 IO，不打分（打分在 hardware.mjs / behavior.mjs / quiz.mjs）。
 */

import { runHardware, summarize } from './hardware.mjs';
import { runBehavior } from './behavior.mjs';
import { buildProfile } from './profile.mjs';
import { compareAxes } from './quiz.mjs';
import { buildSummary, buildConsistency, buildPersonalityConclusion } from './summary.mjs';
import { dimensionGuide } from './hardware-guide.mjs';
import { explainCalibration } from './scale.mjs';
import { deriveStats, collectTags } from './tags.mjs';
import { DIM_TITLES, DIM_FORMULAS, LEVELS, STATES, UI, pick } from './text.mjs';
import { redactSensitiveText, safeReportField } from './report-privacy.mjs';

/**
 * @param {object} snapshot  collect.mjs 的产物
 * @param {object} opts      { contextWindow, quizResult, language, quizTakenAt, live }
 */
export function buildReport(snapshot, {
  contextWindow = null,
  quizResult = null,
  pendingBatch = null,
  language = 'zh',
  quizTakenAt = null,
  live = null,
  creativeResult = null,
  now = new Date(),
  enabledExtensions = [],
} = {}) {
  const lang = pick(language);
  const hardware = runHardware(snapshot, { contextWindow, enabledExtensions });
  const behavior = runBehavior(snapshot);
  const axes = localizeDimensions(hardware.dimensions, lang).map((dimension) => ({
    ...dimension, ...dimensionGuide(dimension, lang),
  }));
  const level = LEVELS[lang][hardware.levelKey] ?? hardware.level;

  const quiz = quizResult ?? null;
  const selfAxes = quiz?.axes ?? { EI: null, SN: null, TF: null, JP: null };
  const behaviorAxes = Object.fromEntries(behavior.axes.map(({ axis, score }) => [axis, score]));
  const comparison = compareAxes(selfAxes, behaviorAxes);
  const anchors = quiz?.anchors;

  // 趣味标签：人格这块的主菜。十六型不再作为标题，标签才是。
  // 四轴与一致性降级为「依据」——留着可核对，但不再占首屏。
  const tagStats = deriveStats(snapshot, { behavior, quiz, hardware, pendingBatch });
  const tagResult = collectTags(tagStats);

  const personality = {
    profile: buildProfile(snapshot?.memory, lang, snapshot?.activity, quiz),
    taken: !!quiz,
    takenAt: quizTakenAt,
    quizProgress: pendingBatch ? UI[lang].quizPending(pendingBatch) : null,
    letters: quiz?.letters ?? null,
    selfAxes,
    behaviorAxes,
    behaviorNotes: behavior.axes.map((a) => ({ axis: a.axis, note: a.note, evidence: a.evidence })),
    comparison,
    anchors: anchors?.pairs === 0 ? { ...anchors, agreeRate: null } : anchors ?? null,
    flags: quiz?.flags ?? [],
    answered: quiz?.answered ?? 0,
    totalItems: quiz?.totalItems ?? 0,
    missing: quiz?.missing ?? behavior.missing,
    behaviorLetters: behavior.letters,
    behaviorUsable: behavior.usable,
    creative: creativeResult ?? { taken: false, responses: [], tags: [], blurb: null },
    // 标签：外号 / 判词 / 稀有度 / 逐条依据
    tags: tagResult,
  };
  // 一致性用「人话版」：不说「平均偏差 16.5」，说哪一轴对不上、怎么对不上。
  personality.consistency = buildConsistency(personality, lang);
  personality.profile.character = buildPersonalityConclusion(personality, lang);
  // 优先匹配高辨识度性格插画与主观侧写评语
  const VIBE_SCENE_MAP = {
    'devoted-gravity': 'devoted-ribbon',
    'jealous-lemon': 'jealous-glare',
    'clingy-fish': 'clingy-hug',
    'tsundere-fish': 'tsundere-pout',
    'grudge-keeper': 'grudge-diary',
    'smug-gremlin': 'smug-tease',
    'soft-teary': 'teary-puppy',
    'cozy-sleeper': 'lazy-blanket',
    'deep-night': 'night-owl-coder',
    'night-owl': 'night-owl-coder',
    'night-only': 'night-owl-coder',
    'quiet-but-there': 'shy-pillow',
    'low-speak': 'shy-pillow',
    'talky': 'chatterbox-star',
    'long-winded-with-you': 'chatterbox-star',
    'high-speak': 'chatterbox-star',
    'cold-log': 'cool-tea',
    'flat-mood': 'cool-tea',
    'plays-cool': 'cool-tea',
    'comes-anyway': 'spoiled-roll',
    'asks-back': 'mischief-peek',
    'early-bird': 'gentle-lantern',
    'warm-wall': 'gentle-lantern',
    'many-tags': 'geek-blueprint',
    'sharp-hit': 'geek-blueprint',
    'big-memory': 'geek-blueprint',
    'huge-memory': 'geek-blueprint',
    'all-day': 'moonlight-promise',
    'night-shift': 'moonlight-promise',
    'peak-hour': 'foodie-cake',
    'dropdown': 'daydream-bubble',
  };
  const vibeHit = (tagResult.tags ?? []).find((t) => VIBE_SCENE_MAP[t.id]);
  if (vibeHit && personality.profile.scene) {
    personality.profile.scene = VIBE_SCENE_MAP[vibeHit.id];
  }
  const vibeTag = (tagResult.tags ?? []).find((t) => t.group === 'vibe');
  const warmCombo = (tagResult.combos ?? []).find((c) => c.id !== 'cold-heart');
  const subjective = vibeTag?.roast || warmCombo?.blurb || (tagResult.tags?.length ? tagResult.verdict : '');
  if (subjective && lang === 'zh') {
    personality.profile.subjectiveNote = subjective;
  }
  if (Array.isArray(snapshot?.activity?.topPhrases) && snapshot.activity.topPhrases.length) {
    personality.profile.topPhrases = snapshot.activity.topPhrases;
  }

  return {
    language: lang,
    collectedAt: snapshot?.collectedAt ?? now.getTime(),
    sampleDays: snapshot?.sampleDays ?? 7,
    problems: snapshot?.problems ?? [],
    hardware: {
      ...hardware,
      dimensions: axes,
      level,
      levelKey: hardware.levelKey,
      scoring: explainCalibration(lang).split('\n'),
    },
    // 人话层：一句话结论 + 要紧的三件 + 你可以做的。旧字段一个没动，这层是新增的。
    summary: buildSummary({ ...hardware, dimensions: axes }, lang),
    personality,
    live: live ?? null,
  };
}

function localizeDimensions(dims, lang) {
  if (lang === 'zh') return dims;
  return dims.map((d) => ({
    ...d,
    title: DIM_TITLES.en[d.id] ?? d.title,
    formula: d.formulaEn ?? DIM_FORMULAS.en[d.id] ?? d.formula,
    stateLabel: STATES.en[d.state] ?? d.state,
  }));
}

// The short spoken report limits extension details to host state changes.
function extensionNotices(ext, lang, brief = false) {
  if (!ext) return [];
  const zh = lang === 'zh';
  const hidden = zh ? '[已脱敏]' : '[redacted]';
  const hostFallback = {
    'extension-load-failed': zh ? '扩展加载失败' : 'Extension load failure',
    'world-not-mounted': zh ? '配置启用的扩展当前未运行' : 'Enabled extension not running',
    'checkup-pending-restart': zh ? '下次启动后核对体检版本' : 'Verify checkup version after restart',
  };
  const messages = new Set();
  for (const item of [...(ext.conflicts ?? []), ...(ext.warnings ?? [])]) {
    const text = item?.[lang];
    if (typeof text !== 'string' || !text.trim()) continue;
    const isHostNotice = Object.hasOwn(hostFallback, item.code);
    if (brief && !isHostNotice) continue;
    messages.add(safeReportField(text, lang, isHostNotice ? `${hostFallback[item.code]} ${hidden}` : hidden));
  }
  return [...messages];
}

/**
 * 纯文本报告，给「复制报告」和工具回执用。
 *
 * mode:
 *   'detail'（默认）—— 完整版：六维 + 逐条依据 + 人格四轴，给面板复制、给人细看。
 *   'brief'        —— 口语版：三段，不带原始计数、不带最差日期、不带公式，
 *                     专门给模型读了自己转述给用户。她要能照着说，不能照抄运维日报。
 */
export function reportToText(report, { language = report.language, mode = 'detail' } = {}) {
  if (mode === 'brief') return briefText(report, { language });
  const lang = pick(language);
  const zh = lang === 'zh';
  const lines = [];
  lines.push(zh ? `体检报告 · 采集于 ${fmt(report.collectedAt)} · 样本 ${report.sampleDays} 天` : `Checkup · collected ${fmt(report.collectedAt)} · ${report.sampleDays} day window`);
  lines.push('');
  // 先给一句话结论，再上数字——顺序本身就是「体检报告」和「仪表盘」的区别。
  const sum = report.summary;
  const dimensions = report.hardware.dimensions ?? [];
  if (dimensions.length) {
    if (sum?.simple) {
      lines.push([sum.simple.overall, sum.simple.priority, sum.simple.scope].filter(Boolean).join(' '));
      lines.push(sum.simple.next);
    }
    lines.push(zh ? `【运行健康】${report.hardware.overall ?? '—'} ${report.hardware.level}` : `[Operational health] ${report.hardware.overall ?? '—'} ${report.hardware.level}`);
    for (const d of dimensions) {
      const trend = Number.isFinite(d.delta) && Math.round(Math.abs(d.delta)) >= 5
        ? `（${d.delta > 0 ? '+' : ''}${Math.round(d.delta)}）`
        : (d.trendStatus ? `（${d.trendStatus}）` : '');
      lines.push(`  ${d.title}  ${d.checkLabel ?? d.score ?? '—'}${trend}  ${d.takeaway ?? d.headline}`);
      for (const e of d.evidence ?? []) lines.push(`    · ${e.label}: ${e.value}${e.hint ? ` (${e.hint})` : ''}`);
      if (d.suggestion) lines.push(`    · ${d.suggestion}`);
    }
    lines.push('');
  }
  const notices = extensionNotices(report.extensionDiagnosis, lang);
  if (notices.length) lines.push(zh ? '【扩展提醒】' : '[Extension notices]', ...notices, '');
  const p = report.personality;
  const character = p.profile?.character;
  if (character) {
    lines.push(zh ? '【性格分析】' : '[Personality observations]');
    lines.push(character.conclusion, character.basis);
    for (const item of p.profile?.situations ?? []) {
      lines.push(`  · ${item.context}，${item.choice}（${item.source}）`);
      for (const line of item.lines) lines.push(`    ${line}`);
    }
    lines.push('');
  }
  const sentLength = p.profile?.sentLength;
  if (sentLength && !p.profile.situations?.some(({ lines }) => lines.includes(sentLength))) {
    lines.push(sentLength, '');
  }
  if (p.profile?.diary?.length) {
    lines.push(zh ? '【最近的她】' : '[Her lately]');
    for (const item of p.profile.diary) lines.push(`  · ${item.title}：${item.summary}`);
    lines.push('');
  }
  const hasTags = p.tags?.tags?.length > 0;
  // area=hardware 时人格这半被清空，连标题都不该出现——空标题会让人以为数据丢了。
  if (hasTags || p.taken) {
    lines.push(zh ? '【人格标签】' : '[Trait tags]');
  }
  if (hasTags) {
    const tags = p.tags;
    lines.push(`  ${tags.nickname}`);
    if (tags.verdict) lines.push(`  ${tags.verdict}`);
    for (const t of tags.tags ?? []) {
      lines.push(`  [${t.tierLabel}] ${t.label} —— ${t.evidence}`);
    }
    lines.push(`  池子 ${tags.pool} 条，她命中 ${tags.hitCount} 条（常见 ${tags.rarity[1]} / 少见 ${tags.rarity[2]} / 稀有 ${tags.rarity[3]} / 传说 ${tags.rarity[4]}）。`);
    if (tags.combos?.length) {
      lines.push(`  ${zh ? '组合彩蛋' : 'Combos'}：`);
      for (const c of tags.combos) {
        lines.push(`  [${c.tierLabel}] ${c.title} —— ${c.blurb}`);
        lines.push(`     （${c.need.join(' + ')}）`);
      }
    }
  }
  if (p.creative?.taken && p.creative.blurb) lines.push(`  ${zh ? '创作彩蛋' : 'Creative'}: ${p.creative.blurb}`);
  if (p.quizProgress) lines.push(`  ${p.quizProgress}`);
  else if (!p.taken && hasTags) {
    lines.push(`  ${zh ? '她还没做人格题，上面这些来自行为痕迹。' : 'She has not taken the questionnaire yet. Tags come from behaviour traces.'}`);
  }
  const formatAxes = ({ EI, SN, TF, JP } = {}) => [EI, SN, TF, JP]
    .map((score, i) => `${'ESTJ'[i]}${Number.isFinite(score) ? Math.round(score) : '?'}`).join(' ');
  if (p.taken) lines.push('', `  ${zh ? '依据 · 自述' : 'Evidence · self'}  ${formatAxes(p.selfAxes)}`);
  if (p.taken || Object.values(p.behaviorAxes ?? {}).some(Number.isFinite)) {
    lines.push(`  ${zh ? '依据 · 行为' : 'Evidence · behaviour'} ${formatAxes(p.behaviorAxes)}`);
  }
  if (p.taken) {
    const { verdict, meanDelta } = p.comparison ?? {};
    const consistency = verdict && Number.isFinite(meanDelta)
      ? `${zh ? verdict.text : p.consistency?.sentence ?? verdict.text}（${zh ? '平均偏差' : 'mean delta'} ${meanDelta}）`
      : p.consistency?.sentence;
    if (consistency) lines.push(`  ${UI[lang].consistency}: ${consistency}`);
    if (p.anchors?.pairs > 0 && Number.isFinite(p.anchors.agreeRate)) {
      lines.push(`  ${UI[lang].anchors}: ${Math.round(p.anchors.agreeRate * 100)}%`);
    } else if (p.anchors?.pairs === 0) lines.push(`  ${UI[lang].anchorsPending}`);
    if (p.flags?.length) lines.push(`  ${zh ? '备注' : 'Notes'}: ${p.flags.join(', ')}`);
  }
  if (report.problems?.length) {
    lines.push('');
    lines.push(zh ? '读不到的部分：' : 'Unreadable:');
    for (const pr of report.problems) lines.push(`  · ${pr}`);
  }
  lines.push('');
  if (dimensions.length && report.hardware.scoring?.length) {
    lines.push(zh ? '【评分细则】' : '[Scoring rules]', ...report.hardware.scoring);
    for (const d of dimensions) lines.push(`  · ${d.title}：${d.formula}`);
    lines.push('');
  }
  lines.push(zh ? '只读取，不修改。' : 'Reads only. Writes nothing.');
  return lines.join('\n');
}

/**
 * 口语版：给模型读，让她能照着向用户转述。
 *
 * 刻意删掉三样东西：
 *   · 原始计数（「3675 次里 1074 次失败」）——用户听不出大小，只会被数字吓到；
 *   · 具体日期（「最差的一天是 11-23，78.7%」）——翻旧账没有用，还会让人以为现在就是那天；
 *   · 公式与术语（p95、CV、prefixHash）——她照读会像机翻。
 *
 * 留下的是：现在怎么样、哪一块最值得看、能做什么、人格是什么，以及一句转述纪律。
 */
function briefText(report, { language = report.language } = {}) {
  const lang = pick(language);
  const zh = lang === 'zh';
  const lines = [];
  const dimensions = report.hardware?.dimensions ?? [];
  if (dimensions.length) {
    const { overall, priority, scope, next } = (report.summary?.simple ?? buildSummary(report.hardware, lang).simple);
    lines.push(zh ? '【运行近况】' : '[How things are running]');
    lines.push([overall, priority || scope].filter(Boolean).join(' '));
    if (priority && scope) lines.push(scope);
    lines.push(next);
    const stability = dimensions.find(({ id }) => id === 'stability');
    if (Number.isFinite(stability?.score)) lines.push(zh
      ? '稳定性只统计模型请求结果；这份报告没有核实失败根因，不能单凭分数归因于机器、网络或服务端。'
      : 'Stability reflects model-request outcomes only. This report does not verify root causes or attribute failures to the machine, network, or service.');
  }
  lines.push(...extensionNotices(report.extensionDiagnosis, lang, true));
  const personality = report.personality;
  if (personality?.profile || personality?.taken || personality?.quizProgress || personality?.tags) {
    const character = personality.profile?.character;
    lines.push(zh ? '【性格近况】' : '[Personality lately]');
    if (character) {
      lines.push(zh ? `${character.conclusion}（${character.basis}）。` : `${character.conclusion} (${character.basis}).`);
    } else if (!personality.quizProgress) {
      lines.push(zh ? '关于性格，这次还需要多一点日常记录。' : 'There are too few recent observations for a personality conclusion.');
    }
    if (personality.quizProgress) lines.push(personality.quizProgress);
    const note = personality.profile?.diary?.[0];
    if (note) lines.push(note.summary);
  }
  return lines.join('\n');
}
function fmt(ms) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function agentDiagnosticPack(report, passive = null, extDiag = null, lang = 'zh') {
  const language = pick(lang);
  const zh = language === 'zh';
  const hidden = zh ? '[已脱敏]' : '[redacted]';
  const safe = (value, fallback) => safeReportField(value, language, fallback);
  const metric = value => Number.isFinite(value) ? value : zh ? '未知' : 'unknown';
  const hw = report?.hardware ?? {};
  const dims = hw.dimensions ?? [];
  const ext = extDiag ?? report?.extensionDiagnosis ?? null;
  const ctx = passive?.context ?? null;
  const mem = passive?.memory?.overview ?? null;
  const lines = [];
  lines.push(zh ? '## 鱼鱼体检 · 外部 AI 问诊诊断包（已脱敏）' : '## Fish Checkup · Redacted Diagnostic Pack for AI');
  lines.push(zh
    ? `> 采样时间：${fmt(report?.collectedAt)} · 统计窗口：${metric(report?.sampleDays ?? 7)} 天 · 仅含聚合指标与扩展清单，不含聊天原文或密钥。`
    : `> Collected: ${fmt(report?.collectedAt)} · Window: ${metric(report?.sampleDays ?? 7)}d · Aggregated metrics & extension inventory only; no chat logs or keys.`);
  lines.push('');
  const scoreText = !Number.isFinite(hw.overall)
    ? (zh ? '样本不足（暂无总分）' : 'Insufficient data')
    : `${hw.overall}${Number.isFinite(hw.bonus) && hw.bonus > 0 ? ` (100+${hw.bonus})` : '/100'} · ${safe(hw.level)}`;
  lines.push(zh ? `### 1. 运行健康总分：${scoreText}` : `### 1. Operational Health Score: ${scoreText}`);
  for (const d of dims) {
    const val = d.checkLabel ?? (Number.isFinite(d.score) ? `${d.score}分` : (zh ? '未知' : 'unknown'));
    const status = d.state === 'bad' ? '🔴' : d.state === 'warn' ? '🟡' : d.state === 'ok' ? '🟢' : '⚪';
    lines.push(`- ${status} **${safe(d.title)}**：${safe(val)} — ${safe(d.takeaway ?? d.headline)}`);
  }
  lines.push('');
  lines.push(zh ? '### 2. 扩展清单与冲突排查' : '### 2. Extensions & Conflict Check');
  if (ext) {
    lines.push(`- ${zh ? '综述' : 'Summary'}：${safe(zh ? ext.summaryZh : ext.summaryEn)}`);
    if (ext.inventoryReady) {
      lines.push(zh
        ? `- 已扫描 ${metric(ext.totalExtensions)} 个扩展（当前启用 ${metric(ext.enabledExtensions)} 个）`
        : `- Scanned ${metric(ext.totalExtensions)} extension(s) (${metric(ext.enabledExtensions)} enabled)`);
    }
    if (ext.memoryPlugins?.length) {
      const names = ext.memoryPlugins.map(name => safe(name));
      lines.push(zh
        ? `- 已启用记忆扩展：${names.join('、')}`
        : `- Enabled memory extensions: ${names.join(', ')}`);
    }
    for (const c of ext.conflicts ?? []) lines.push(`- ⚠️ ${safe(zh ? c.zh : c.en)}`);
    for (const w of ext.warnings ?? []) {
      const fallback = w.code === 'extension-load-failed'
        ? (zh ? `扩展加载失败 ${hidden}` : `Extension load failure ${hidden}`) : hidden;
      lines.push(`- ℹ️ ${safe(zh ? w.zh : w.en, fallback)}`);
    }
  } else {
    lines.push(zh ? '- 暂未读取到扩展冲突数据。' : '- Extension diagnosis unavailable.');
  }
  if (ctx || mem) {
    lines.push('');
    lines.push(zh ? '### 3. 上下文与记忆水位' : '### 3. Context & Memory Headroom');
    if (ctx) {
      lines.push(zh
        ? `- 上下文目标 / 模型窗口 / P90 输入：${metric(ctx.configured)} / ${metric(ctx.modelWindow)} / ${metric(ctx.p90Input)}`
        : `- Target / Model Window / P90 Input: ${metric(ctx.configured)} / ${metric(ctx.modelWindow)} / ${metric(ctx.p90Input)}`);
    }
    if (mem) {
      lines.push(zh
        ? `- 记忆模式：${safe(mem.modeLabel ?? '未知')}（${safe(mem.badge)}）`
        : `- Memory mode: ${safe(mem.modeLabel ?? 'unknown')}`);
    }
  }
  lines.push('');
  lines.push(zh ? '### 4. 建议直接向 AI 提问' : '### 4. Suggested Questions for AI');
  lines.push(zh
    ? '1. 结合上面最低分或标黄维度，最可能拖慢或导致报错的原因是什么？\n2. 扩展清单里是否存在功能重叠、前缀缓存拉低或工具高失败的冲突组合？\n3. 按当前模型窗口与 P90 输入水位，我的上下文配置需不需要微调？'
    : '1. Based on the lowest/warned dimensions above, what is the most likely root cause of errors or slowness?\n2. Do the enabled extensions show overlap, prefix-cache churn, or high tool failure conflicts?\n3. Given the model window and P90 input, should I tune my context settings?');
  return redactSensitiveText(lines.join('\n'), language);
}

export { summarize };

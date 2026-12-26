import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { redactSensitiveText } from './mental-checkup.mjs';
import { profileClock } from './profile.mjs';
import { mainRequest } from './usage-metrics.mjs';

const DAY_MS = 86_400_000;
const FILE_LIMIT = 24_576;

function rootReal(workspaceDir) {
  if (!workspaceDir) return null;
  try {
    const info = lstatSync(workspaceDir);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return realpathSync(workspaceDir);
  } catch {
    return null;
  }
}

function safeFile(root, relPath) {
  const parts = String(relPath ?? '').split(/[\\/]/).filter(Boolean);
  if (!parts.length) return null;
  let cursor = root;
  let fd;
  try {
    for (const part of parts) {
      cursor = join(cursor, part);
      const info = lstatSync(cursor);
      if (info.isSymbolicLink()) return null;
    }
    fd = openSync(cursor, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) return null;
    const real = realpathSync(cursor);
    const rel = relative(root, real);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('..\\')) return null;
    const realStat = lstatSync(real);
    if (realStat.isSymbolicLink() || !realStat.isFile()) return null;
    if ((fdStat.ino && realStat.ino !== fdStat.ino) || (fdStat.dev && realStat.dev !== fdStat.dev)) return null;
    return { path: real, relPath: rel.replace(/\\/g, '/'), dev: fdStat.dev, ino: fdStat.ino, size: fdStat.size, mtimeMs: fdStat.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function readSafe(file) {
  let fd;
  try {
    fd = openSync(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || (file.ino && st.ino !== file.ino) || (file.dev && st.dev !== file.dev)) return '';
    const buf = Buffer.alloc(Math.min(FILE_LIMIT, Math.max(0, st.size || FILE_LIMIT)));
    const readBytes = readSync(fd, buf, 0, buf.length, 0);
    const bytes = buf.subarray(0, readBytes);
    for (let end = bytes.length; end >= Math.max(0, bytes.length - 4); end -= 1) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)); } catch {}
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function listRecentNotes(root, max = 30) {
  try {
    const dir = join(root, 'notes');
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(md|txt)$/i.test(entry.name))
      .map((entry) => safeFile(root, `notes/${entry.name}`))
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, max);
  } catch {
    return [];
  }
}

// Use UTC midnight only as a sortable key for calendar dates in the deployment's zone.
const dayNumber = day => Date.parse(day + 'T00:00:00Z');
const dayKey = key => new Date(key).toISOString().slice(0, 10);
function documentDay(file, clock, now, dated = false) {
  const match = dated && file.relPath.match(/(\d{4})[-_]?(\d{2})[-_]?(\d{2})/);
  if (match) {
    const date = match.slice(1).join('-');
    const key = dayNumber(date);
    if (Number.isFinite(key) && dayKey(key) === date) return key;
  }
  return file.mtimeMs > now ? Infinity : dayNumber(clock(file.mtimeMs).day);
}

const TOPIC_LEXICON = [
  { key: 'coding', zh: '写代码 / 折腾项目', en: 'Coding & building', re: /代码|调试|修复|发版|重构|插件|bug|commit|测试|脚本/gi },
  { key: 'music', zh: '听歌 / 音频放松', en: 'Music & audio', re: /听歌|音乐|歌单|旋律|耳机|唱歌|bgm/gi },
  { key: 'art', zh: '画画 / 视觉审美', en: 'Drawing & visuals', re: /画画|插画|配色|排版|截图|预览|主题|海报/gi },
  { key: 'food', zh: '聊吃的 / 零食夜宵', en: 'Food & snacks', re: /奶茶|咖啡|夜宵|火锅|蛋糕|零食|晚饭|午饭|早餐/gi },
  { key: 'sleep', zh: '关心睡觉 / 作息提醒', en: 'Sleep & rest reminders', re: /早点睡|熬夜|睡觉|晚安|困了|休息|午睡/gi },
  { key: 'game', zh: '玩游戏 / 摸鱼娱乐', en: 'Gaming & leisure', re: /游戏|抽卡|副本|打牌|桌宠|摸鱼|开黑/gi },
  { key: 'chat', zh: '粘人闲聊 / 分享日常', en: 'Chatting & daily sharing', re: /想你|陪我|抱抱|亲亲|聊聊|吐槽|开心/gi },
];

const CATCHPHRASE_CANDIDATES = [
  '不过说真的', '说白了', '讲真', '顺便一提', '其实吧', '先别急', '稳住',
  '嘿嘿', '哼哼', '呜呜', '嘻嘻', '哈哈', '嗯嗯', '确实', '其实', '感觉', '好吧', '行吧', '没事', '有点',
  '没毛病', '问题不大', '有点意思', '好耶', '冲呀', '贴贴',
];

const ADDRESSING_CANDIDATES = [
  '老大', '老板', '主人', '哥哥', '姐姐', '宝宝', '亲爱的', '大叔', '老师', '朋友', '小伙伴',
  'boss', 'master', 'partner', 'dear',
];

const LINGERING_RE = /(?:想|记得|答应|下次|别忘|还要|惦记|约定|还没|一直想|打算|准备去)[^。！？!\?\r\n]{3,36}/g;

function cleanSnippet(raw, lang) {
  return redactSensitiveText(String(raw ?? '').replace(/[`*_#>\[\]]/g, '').replace(/\s+/g, ' ').trim(), lang).slice(0, 68);
}

function analyzeHabits(snapshot, now, sampleDays, clock, today) {
  const records = Array.isArray(snapshot?.usage?.records) ? snapshot.usage.records : [];
  const main = records.filter((r) => r && mainRequest(r, r.sessionId === 'main')
    && r.outcome !== 'discarded'
    && Number.isFinite(r.ts) && r.ts <= now);
  const firstDay = today - (sampleDays - 1) * DAY_MS;
  const buckets = { morning: 0, day: 0, evening: 0, night: 0 };
  const activeDays = new Set();
  for (const r of main) {
    const { day, hour: h } = clock(r.ts);
    if (dayNumber(day) < firstDay) continue;
    if (h >= 5 && h < 10) buckets.morning += 1;
    else if (h >= 10 && h < 18) buckets.day += 1;
    else if (h >= 18 && h < 23) buckets.evening += 1;
    else buckets.night += 1;
    activeDays.add(day);
  }
  // COO usage.jsonl counts provider attempts, not turns. Only the tool log
  // distinguishes a successful end_turn without a send in the same round.
  const turns = snapshot?.activity?.turns;
  const quietTurns = Number.isInteger(turns?.totalRounds) && turns.totalRounds > 0
    && Number.isInteger(turns.silentRounds) && turns.silentRounds >= 0 && turns.silentRounds <= turns.totalRounds
    ? turns.silentRounds : null;
  const total = Object.values(buckets).reduce((sum, n) => sum + n, 0);
  const entries = Object.entries(buckets).sort((a, b) => b[1] - a[1]);
  const topBucket = total ? entries[0][0] : null;
  const topCount = entries[0]?.[1] ?? 0;
  const topShare = total ? Math.round((topCount / total) * 100) : null;
  return {
    sampleCount: total,
    activeDays: activeDays.size,
    topBucket,
    topShare,
    buckets,
    nightShare: total ? Math.round((buckets.night / total) * 100) : null,
    quietTurns,
  };
}

export function buildFishWatch({
  workspaceDir = null,
  snapshot = null,
  personality = null,
  mentalOverview = null,
  companionName = 'Coo',
  language = 'zh',
  timezone,
  now = Date.now(),
} = {}) {
  const lang = language === 'en' ? 'en' : 'zh';
  const zh = lang === 'zh';
  const t = (z, e) => (zh ? z : e);
  const name = String(companionName || 'Coo').trim() || 'Coo';
  const root = rootReal(workspaceDir);
  let clock;
  try { clock = profileClock(timezone); } catch { clock = profileClock('UTC'); }
  const today = dayNumber(clock(now).day);

  const docs = [];
  if (root) {
    for (const rel of ['PARTNER.md', 'partner/profile.md', 'partner/moments.md', 'HANDOFF.md']) {
      const f = safeFile(root, rel);
      if (f) docs.push({ ...f, ts: documentDay(f, clock, now), source: rel, text: readSafe(f) });
    }
    for (const f of listRecentNotes(root, 30)) {
      docs.push({ ...f, ts: documentDay(f, clock, now, true), source: f.relPath, text: readSafe(f) });
    }
  }

  const observedDocs = docs.filter((d) => d.ts <= today && d.text.trim());
  const recentCutoff = today - 13 * DAY_MS;
  const oldCutoff = today - 44 * DAY_MS;
  const recentDocs = observedDocs.filter((d) => d.ts >= recentCutoff);
  const olderDocs = observedDocs.filter((d) => d.ts < recentCutoff && d.ts >= oldCutoff);

  // 1. 最近最喜欢做什么（主题统计）
  const topicCounts = TOPIC_LEXICON.map((item) => {
    let recentHits = 0;
    let totalHits = 0;
    const sources = new Set();
    for (const doc of observedDocs) {
      const matches = doc.text.match(item.re);
      const count = matches ? matches.length : 0;
      if (count > 0) {
        totalHits += count;
        if (doc.ts >= recentCutoff) recentHits += count;
        sources.add(doc.source);
      }
    }
    return {
      key: item.key,
      label: zh ? item.zh : item.en,
      recentHits,
      totalHits,
      sources: [...sources].slice(0, 3),
    };
  }).filter((row) => row.totalHits > 0).sort((a, b) => (b.recentHits - a.recentHits) || (b.totalHits - a.totalHits)).slice(0, 4);

  // 2. 习惯（作息与互动节奏）
  const sampleDays = Number.isFinite(snapshot?.sampleDays) && snapshot.sampleDays > 0 ? Math.min(snapshot.sampleDays, 30) : 30;
  const activityDays = snapshot?.activity?.sampleDays ?? null;
  const habits = analyzeHabits(snapshot, now, sampleDays, clock, today);
  const bucketNames = {
    morning: t('清晨 (05:00–10:00)', 'Morning (05:00–10:00)'),
    day: t('白天 (10:00–18:00)', 'Daytime (10:00–18:00)'),
    evening: t('晚间 (18:00–23:00)', 'Evening (18:00–23:00)'),
    night: t('深夜 (23:00–05:00)', 'Late night (23:00–05:00)'),
  };

  // 3. 口头禅消长
  const countPhrase = (list, phrase) => list.reduce((sum, doc) => sum + (doc.text.split(phrase).length - 1), 0);
  const catchphrases = CATCHPHRASE_CANDIDATES.map((phrase) => {
    const recent = countPhrase(recentDocs, phrase);
    const older = countPhrase(olderDocs, phrase);
    return { phrase, recent, older, delta: recent - older };
  })
    .filter((row) => row.recent >= 2 || (row.recent > 0 && row.delta > 0))
    .sort((a, b) => (b.delta - a.delta) || (b.recent - a.recent))
    .slice(0, 5);

  // 4. 对你的称呼变化
  const addressingHits = [];
  const chronological = [...observedDocs].sort((a, b) => a.ts - b.ts);
  for (const term of ADDRESSING_CANDIDATES) {
    let count = 0;
    let firstDoc = null;
    let lastDoc = null;
    for (const doc of chronological) {
      const hits = doc.text.split(term).length - 1;
      if (hits > 0) {
        count += hits;
        if (!firstDoc) firstDoc = doc;
        lastDoc = doc;
      }
    }
    if (count > 0 && firstDoc && lastDoc) {
      addressingHits.push({
        term,
        count,
        firstSeen: dayKey(firstDoc.ts),
        lastSeen: dayKey(lastDoc.ts),
        source: lastDoc.source,
      });
    }
  }
  addressingHits.sort((a, b) => b.count - a.count);

  // 5. 最近最常惦记的事情
  const lingeringMap = new Map();
  for (const doc of recentDocs) {
    const matches = doc.text.match(LINGERING_RE) ?? [];
    for (const raw of matches) {
      const snippet = cleanSnippet(raw, lang);
      if (snippet.length < 6) continue;
      const key = snippet.slice(0, 12);
      const prev = lingeringMap.get(key) ?? { snippet, count: 0, days: new Set(), sources: new Set() };
      prev.count += 1;
      prev.days.add(dayKey(doc.ts));
      prev.sources.add(doc.source);
      lingeringMap.set(key, prev);
    }
  }
  const lingering = [...lingeringMap.values()]
    .map((item) => ({ snippet: item.snippet, count: item.count, dayCount: item.days.size, sources: [...item.sources].slice(0, 2) }))
    .sort((a, b) => (b.dayCount - a.dayCount) || (b.count - a.count))
    .slice(0, 4);

  // 6. 比较两段时间内的篇均字数。
  const recentChars = recentDocs.reduce((s, d) => s + d.text.length, 0);
  const olderChars = olderDocs.reduce((s, d) => s + d.text.length, 0);
  const recentAvg = recentDocs.length ? Math.round(recentChars / recentDocs.length) : null;
  const olderAvg = olderDocs.length ? Math.round(olderChars / olderDocs.length) : null;
  const deltaPct = recentAvg && olderAvg ? Math.round(((recentAvg - olderAvg) / olderAvg) * 100) : null;
  const monthComparison = {
    comparable: recentDocs.length > 0 && olderDocs.length > 0,
    recentDocs: recentDocs.length,
    olderDocs: olderDocs.length,
    recentAvgChars: recentAvg,
    olderAvgChars: olderAvg,
    deltaPct,
    recentTopTopic: topicCounts[0]?.label ?? null,
    summaryFact: recentDocs.length > 0 && olderDocs.length > 0
      ? t(
        `近 14 天扫描 ${recentDocs.length} 份记录（篇均 ${recentAvg} 字），第 15–45 天扫描 ${olderDocs.length} 份记录（篇均 ${olderAvg} 字）。`,
        `${recentDocs.length} records in the last 14d (avg ${recentAvg} chars) vs ${olderDocs.length} in days 15–45 (avg ${olderAvg} chars).`,
      )
      : t(
        `近 14 天找到 ${recentDocs.length} 份记录，第 15–45 天找到 ${olderDocs.length} 份，暂无法比较篇均字数。`,
        `Found ${recentDocs.length} record(s) in the last 14d and ${olderDocs.length} in days 15–45. Not enough samples for comparison.`,
      ),
    playfulNote: recentDocs.length > 0 && olderDocs.length > 0
      ? (deltaPct >= 25
        ? t(`近 14 天的记录篇均比第 15–45 天长 ${deltaPct}%，最近写得更详细了。`, `Records from the last 14 days average ${deltaPct}% longer than those from days 15–45.`)
        : deltaPct <= -20
          ? t(`近 14 天的记录篇均比第 15–45 天短 ${Math.abs(deltaPct)}%，最近更精练了。`, `Records from the last 14 days average ${Math.abs(deltaPct)}% shorter than those from days 15–45.`)
          : t('近 14 天与第 15–45 天的记录篇均字数相近。', 'Average length is similar for the last 14 days and days 15–45.'))
      : t('两个时段的记录还不足以比较。', 'More records are needed to compare the two periods.'),
  };

  // 7. 客观行为变化时间线（不复读性格侧写结论，专注可核验的行为里程碑）
  const timeline = [];
  if (addressingHits.length) {
    const primaryAddr = addressingHits[0];
    timeline.push({
      date: primaryAddr.firstSeen,
      kind: 'addressing',
      text: t(`记录中首次出现称呼「${primaryAddr.term}」（来源 ${primaryAddr.source}）`, `First observed addressing you as "${primaryAddr.term}" (${primaryAddr.source})`),
    });
  }
  if (catchphrases.length && catchphrases[0].delta > 0) {
    const topPhrase = catchphrases[0];
    timeline.push({
      date: t('近 14 天', 'Last 14d'),
      kind: 'phrase',
      text: t(`口头禅「${topPhrase.phrase}」出现频次上升（${topPhrase.older} → ${topPhrase.recent} 次）`, `Catchphrase "${topPhrase.phrase}" rose from ${topPhrase.older} to ${topPhrase.recent} occurrences`),
    });
  }
  if (monthComparison.comparable) {
    timeline.push({
      date: t('篇均字数对比', 'Average length'),
      kind: 'volume',
      text: monthComparison.summaryFact,
    });
  }
  if (lingering.length) {
    timeline.push({
      date: t('近期惦记', 'Lingering'),
      kind: 'lingering',
      text: t(`在 ${lingering[0].dayCount} 天里提起「${lingering[0].snippet}」（共 ${lingering[0].count} 次）`, `Mentioned "${lingering[0].snippet}" ${lingering[0].count}x across ${lingering[0].dayCount} day(s)`),
    });
  }
  if (!timeline.length && recentDocs.length) {
    for (const doc of recentDocs.slice(0, 3)) {
      timeline.push({ date: dayKey(doc.ts), kind: 'note', text: `${doc.source} · ${cleanSnippet(doc.text, lang)}` });
    }
  }

  // 8. 观察摘要（不同来源使用各自的时间窗）
  const reportLines = [
    t(`## 🔭 鱼鱼观察摘要（${name}）`, `## 🔭 Fish Watch Summary (${name})`),
    t(`> 本地 0 Token 只读统计 · 已扫描 ${docs.length} 份工作区记录 · 近 ${sampleDays} 天主会话请求 ${habits.sampleCount} 条`, `> Local 0-token read-only stats · Scanned ${docs.length} workspace files · ${habits.sampleCount} main-session requests (${sampleDays}d)`),
    '',
    t('### 📊 统计实锤', '### 📊 Observed Statistics'),
    topicCounts.length
      ? t(`- **近期高频兴趣**：${topicCounts.map((x) => `${x.label}（近14天 ${x.recentHits} 次）`).join('、')}`, `- **Top topics**: ${topicCounts.map((x) => `${x.label} (${x.recentHits} hits/14d)`).join(', ')}`)
      : t('- **近期高频兴趣**：暂无足够主题记录', '- **Top topics**: Not enough topic records yet'),
    habits.sampleCount > 0
      ? t(`- **活跃作息**：最常在${bucketNames[habits.topBucket]}出没（占 ${habits.topShare}%，近 ${sampleDays} 天活跃 ${habits.activeDays} 天）`, `- **Active rhythm**: Peak at ${bucketNames[habits.topBucket]} (${habits.topShare}%, active ${habits.activeDays}d/${sampleDays}d)`)
      : t('- **活跃作息**：主会话调用样本不足', '- **Active rhythm**: Insufficient session samples'),
    catchphrases.length
      ? t(`- **高频口头禅**：${catchphrases.map((c) => `「${c.phrase}」(${c.recent}次${c.delta > 0 ? `，较前期 +${c.delta}` : ''})`).join('、')}`, `- **Catchphrases**: ${catchphrases.map((c) => `"${c.phrase}" (${c.recent}x)`).join(', ')}`)
      : t('- **高频口头禅**：暂未抓到显著重复口癖', '- **Catchphrases**: No prominent repeated catchphrases yet'),
    addressingHits.length
      ? t(`- **对你的称呼**：最常用「${addressingHits[0].term}」（共 ${addressingHits[0].count} 次，首次见于 ${addressingHits[0].firstSeen}）`, `- **Addressing you**: Most frequent "${addressingHits[0].term}" (${addressingHits[0].count}x, first seen ${addressingHits[0].firstSeen})`)
      : t('- **对你的称呼**：暂未命中常见称呼记录', '- **Addressing you**: No common addressing pattern matched'),
    lingering.length
      ? t(`- **最近惦记的事**：${lingering.map((l) => `「${l.snippet}」(${l.count}次)`).join('；')}`, `- **Lingering thoughts**: ${lingering.map((l) => `"${l.snippet}" (${l.count}x)`).join('; ')}`)
      : t('- **最近惦记的事**：暂未发现跨天反复惦记条目', '- **Lingering thoughts**: No recurring lingering items found'),
    '',
    t('### 🎭 观察员趣味解读（仅供参考与娱乐）', '### 🎭 Observer Commentary (For Fun)'),
    `- ${monthComparison.playfulNote}`,
    habits.nightShare === null
      ? t('- 暂无可供解读的作息样本。', '- No activity samples to interpret yet.')
      : habits.nightShare >= 30
        ? t(`- 夜猫子指数偏高（深夜出没占 ${habits.nightShare}%），小心别陪着一起熬夜啦。`, `- Night-owl alert (${habits.nightShare}% late-night activity)—watch out for late nights together.`)
        : t(`- ${name} 最常在${bucketNames[habits.topBucket]}冒泡。`, `- ${name} is most active in the ${bucketNames[habits.topBucket]} slot.`),
  ];

  const constraints = mentalOverview?.rules?.hardConstraints;
  const ruleHits = Number.isInteger(constraints) && constraints >= 0 ? constraints : null;
  const moodSamples = mentalOverview?.rhythm?.moodRecords ?? null;
  const valence = mentalOverview?.rhythm?.moodAvg;
  const moodAvg = Number.isFinite(valence) && Math.abs(valence) <= 1 && Number.isSafeInteger(moodSamples) && moodSamples > 0 ? valence : null;
  // These are display estimates. A measured zero is meaningful, an absent input is not.
  const moodEase = moodAvg === null ? null : Math.round((moodAvg + 1) * 50);
  const ruleEase = ruleHits === null ? null : Math.max(42, Math.min(96, Math.round(98 - ruleHits * 0.35)));
  const closeness = habits.sampleCount > 0 && addressingHits.length > 0
    ? Math.min(98, Math.round(72 + Math.min(18, Math.sqrt(habits.sampleCount) * 0.3)
      + (deltaPct > 0 ? Math.min(10, deltaPct * 0.15) : 0)))
    : null;
  const evidence = [];
  if (moodAvg !== null) evidence.push(t(`情绪均值 ${moodAvg.toFixed(2)}`, `Mean valence ${moodAvg.toFixed(2)}`));
  if (ruleHits !== null) evidence.push(t(`硬约束与配额命中 ${ruleHits} 次`, `${ruleHits} hard-rule or quota matches`));
  const gaugeVerdict = evidence.length ? evidence.join(' · ')
    : t('暂无可核验的情绪或规则样本。', 'No mood or rule samples available yet.');

  const profile = personality?.profile ?? {};
  const profileTags = Array.isArray(personality?.tags?.tags)
    ? personality.tags.tags.slice(0, 3).map((x) => x.label).filter(Boolean)
    : [];

  const badges = [];
  if (deltaPct >= 25) badges.push({ icon: '💬', title: t('话匣子全开', 'Chatterbox'), detail: `+${deltaPct}%` });
  if (habits.nightShare >= 12) badges.push({ icon: '🌙', title: t('夜游小鲸鱼', 'Night Owl'), detail: `${habits.nightShare}%` });
  if (topicCounts[0]) {
    const iconMap = { coding: '💻', music: '🎧', art: '🎨', food: '🍰', sleep: '🛌', game: '🎮', chat: '🫧' };
    badges.push({ icon: iconMap[topicCounts[0].key] || '✨', title: topicCounts[0].label.split(' / ')[0], detail: `${topicCounts[0].recentHits}${t('次', 'x')}` });
  }
  if (addressingHits[0]) badges.push({ icon: '🏷️', title: t(`偏爱喊「${addressingHits[0].term}」`, `Calls "${addressingHits[0].term}"`), detail: `${addressingHits[0].count}${t('次', 'x')}` });
  if (lingering[0]) badges.push({ icon: '📌', title: t('悄悄惦记中', 'On Mind'), detail: `${lingering[0].dayCount}${t('天', 'd')}` });

  return {
    generatedAt: now,
    companionName: name,
    zeroToken: true,
    gauges: {
      moodEase,
      ruleEase,
      closeness,
      ruleHits,
      moodAvg,
      verdict: gaugeVerdict,
    },
    badges: badges.slice(0, 4),
    characterCard: {
      title: profile.title || t('温柔观察中', 'Gentle Companion'),
      label: profile.label || personality?.tags?.nickname || name,
      description: profile.description || '',
      scene: profile.scene || null,
      tags: profileTags,
    },
    scope: {
      sampleDays,
      activityDays,
      recentDays: 14,
      olderDays: 45,
      moodDays: snapshot?.memory?.profileDays ?? null,
      moodSamples,
      scannedFiles: docs.length,
      recentFiles: recentDocs.length,
      olderFiles: olderDocs.length,
      sessionSamples: habits.sampleCount,
      note: t(
        `本地只读 · 0 Token。主会话请求取近 ${sampleDays} 天，文档对比近 14 天与第 15–45 天，趣味估算仅供参考。`,
        `Local read-only · 0 tokens. Main requests cover ${sampleDays}d. Documents compare the last 14d with days 15–45. Estimates are for fun.`,
      ),
    },
    favorites: topicCounts,
    habits: {
      ...habits,
      topBucketLabel: bucketNames[habits.topBucket] ?? null,
      rhythmBars: Object.entries(habits.buckets).map(([key, count]) => ({
        key, label: bucketNames[key].split(' (')[0], count,
        pct: habits.sampleCount ? Math.round((count / habits.sampleCount) * 100) : null,
      })),
      fact: habits.sampleCount > 0
        ? t(`近 ${sampleDays} 天统计 ${habits.sampleCount} 次主会话请求，活跃 ${habits.activeDays} 天。最常在${bucketNames[habits.topBucket]}出没（${habits.topShare}%）。`, `${habits.sampleCount} main-session requests in ${sampleDays}d, active on ${habits.activeDays} days. Peak in ${bucketNames[habits.topBucket]} (${habits.topShare}%).`)
        : t(`近 ${sampleDays} 天暂无足够主会话记录，无法统计作息偏好。`, `Not enough main-session logs in ${sampleDays}d to summarize active hours.`),
      playfulNote: habits.sampleCount > 0
        ? (habits.nightShare >= 30
          ? t(`「深夜猫头鹰」：${habits.nightShare}% 的出没都在深夜，半夜不睡就爱偷偷找你。`, `Late-night owl: ${habits.nightShare}% of activity happens after dark.`)
          : habits.quietTurns >= 5 && activityDays > 0
            ? t(`近 ${activityDays} 天工具记录里，有 ${habits.quietTurns} 轮结束时未见发送记录。`, `In ${activityDays}d of tool logs, ${habits.quietTurns} rounds ended without a recorded send.`)
            : deltaPct >= 25
              ? monthComparison.playfulNote
              : t(`「全天候蹲守」：最爱在${bucketNames[habits.topBucket].split(' ')[0]}探头冒泡（占 ${habits.topShare}%）。`, `Always peeking out: most active in ${bucketNames[habits.topBucket]} (${habits.topShare}%).`))
        : t('多聊几轮就能画出专属作息热力图啦。', 'Chat a bit more to reveal the daily rhythm heatmap.'),
    },
    catchphrases,
    addressing: addressingHits.slice(0, 5),
    lingering,
    monthComparison,
    timeline,
    weeklyReportText: reportLines.join('\n'),
  };
}

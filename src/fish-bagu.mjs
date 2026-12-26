import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { redactSensitiveText } from './mental-checkup.mjs';

const MAX_FILES = 28;
const MAX_BYTES = 192 * 1024;
const RULE_FILES = /鱼八股|说话味道|blacklist|规则|清单|手册|自检/i;
const DESCRIPTION_FILES = {
  'template-ack': ['模板接话', 'Template acknowledgment'],
  'parallel-contrast': ['对仗句式', 'Parallel contrast'],
  'stage-action': ['括弧动作戏', 'Parenthetical action'],
  'judge-tone': ['判官腔', 'Judgmental tone'],
  'report-filler': ['汇报套话', 'Report-style filler'],
};

export const FISH_BAGU_RULES = [
  { id: 'template-ack', zh: '模板接话', en: 'Template acknowledgment', pattern: /这条我认|我(先)?记下了|这话我(先)?记着|这句话我(不|先)接|收到主人|这是本鱼最喜欢的/ },
  { id: 'parallel-contrast', zh: '工整对仗', en: 'Parallel contrast', pattern: /不是[^，,。！？\n]{1,16}[，,]\s*(而)?是[^，,。！？\n]{1,18}/ },
  { id: 'stage-action', zh: '括弧动作戏', en: 'Parenthetical action', pattern: /[（(][^）)\n]{0,10}(尾巴|鳍|耳朵|爪子|蹭蹭|摇摇|啪嗒|眨眼|歪头|叉腰)[^）)\n]{0,8}[）)]/ },
  { id: 'judge-tone', zh: '判官腔', en: 'Judgmental tone', pattern: /比刚才稳|比之前的都(重|轻|稳)|我不拦你|我不催你|你自己掂量|(行|好)[，,]\s*我认/ },
  { id: 'report-filler', zh: '汇报套话', en: 'Report-style filler', pattern: /总(的)?(来|而言之)说?|值得一提的是|说白了|本质上(来说)?|作为一(个|名)\s*AI|希望(这|以上)(些)?(对你|能)(有)?(所)?帮助|让我们一起/ },
];

function safeEntries(path) {
  try { return readdirSync(path, { withFileTypes: true }); } catch { return []; }
}

function safeFile(path) {
  try { const info = lstatSync(path); return info.isFile() && !info.isSymbolicLink() ? info : null; } catch { return null; }
}

function dateFolders(memoryDir, start, end) {
  return safeEntries(memoryDir).filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name) && entry.name >= start && entry.name <= end).sort((a, b) => b.name.localeCompare(a.name));
}

function formatSnippetQuote(raw, hit, language) {
  const clean = redactSensitiveText(raw.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/\*\*/g, ''), language);
  if (clean.length <= 68) return clean;
  const idx = hit ? clean.indexOf(hit) : -1;
  if (idx < 0 || idx + hit.length <= 65) return `${clean.slice(0, 67)}…`;
  const start = Math.max(0, idx - 20);
  const end = Math.min(clean.length, Math.max(start + 66, idx + hit.length + 14));
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

function sentenceParts(text) {
  return text.split(/\r?\n/).filter(line => {
    const trimmed = line.trim();
    return trimmed && !/^\s*#{1,6}\s/.test(trimmed) && !/^\s*```/.test(trimmed) && !/严禁|禁止|别说|少说|黑名单|示例|吐槽|自搜|手册/.test(trimmed);
  }).flatMap(line => line.split(/(?<=[。！？!?])\s*/).map(part => part.trim()).filter(Boolean));
}

function chatRecord(line) {
  const match = line.match(/^\s*-\s*〔[^〕]*〕\s*(\d{2}:\d{2}:\d{2})\s+\*\*([^*]+)\*\*：(.+?)\s*⟨([^⟩]*)⟩\s*$/);
  if (!match) return null;
  const [, , speaker, content, metadata] = match;
  const fields = Object.fromEntries([...metadata.matchAll(/(src|spk|nm):([^|⟩]+)/g)].map(item => [item[1], item[2].trim()]));
  return { speaker: speaker.trim(), content: content.trim(), fields };
}

export function scanFishBagu({ workspaceDir = '', companionName = 'Coo', sampleDays = 14, now = Date.now(), language = 'zh' } = {}) {
  const root = workspaceDir;
  const endTime = Number(now);
  const endDate = new Date(endTime).toISOString().slice(0, 10);
  const startDate = new Date(endTime - Math.max(0, Number(sampleDays) || 0) * 86400000).toISOString().slice(0, 10);
  const files = [];
  const identityPath = join(root, 'memory', 'identities.jsonl');
  const identityInfo = safeFile(identityPath);
  const humanSenders = new Set();
  if (identityInfo && identityInfo.size <= MAX_BYTES) {
    try {
      const lines = readFileSync(identityPath, 'utf8').split(/\r?\n/).slice(-2000);
      for (const line of lines) try {
        const item = JSON.parse(line);
        if (item.kind === 'human') for (const value of [item.qq, item.name]) if (value != null) humanSenders.add(String(value).trim());
      } catch {}
    } catch {}
  }
  const folders = dateFolders(join(root, 'memory'), startDate, endDate);
  for (const folder of folders) for (const entry of safeEntries(join(root, 'memory', folder.name)).filter(item => item.isFile() && item.name.toLowerCase().endsWith('.md') && item.name !== '日记.md').sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, 'memory', folder.name, entry.name);
    if (safeFile(path)) files.push({ path, source: 'chat', date: folder.name });
  }
  for (const folder of folders) {
    const dir = join(root, 'memory', folder.name);
    const diary = join(dir, '日记.md');
    if (safeFile(diary)) files.push({ path: diary, source: 'diary', date: folder.name });
  }
  const handoff = join(root, 'HANDOFF.md');
  if (safeFile(handoff)) files.push({ path: handoff, source: 'handoff', date: endDate });
  for (const entry of safeEntries(join(root, 'notes')).filter(item => item.isFile() && item.name.toLowerCase().endsWith('.md') && !RULE_FILES.test(item.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, 'notes', entry.name);
    const info = safeFile(path);
    if (info && info.mtimeMs >= endTime - Math.max(0, Number(sampleDays) || 0) * 86400000 && info.mtimeMs <= endTime) files.push({ path, source: 'notes', date: new Date(info.mtimeMs).toISOString().slice(0, 10) });
  }
  const uniqueFiles = [...new Map(files.map(file => [file.path, file])).values()];
  const seenLines = new Set();
  const samples = [];
  let bytes = 0;
  let scannedFiles = 0;
  for (const file of uniqueFiles) {
    if (scannedFiles >= MAX_FILES || bytes >= MAX_BYTES) break;
    const info = safeFile(file.path);
    if (!info) continue;
    const budget = Math.min(MAX_BYTES - bytes, info.size);
    if (budget <= 0) continue;
    let text;
    try { text = readFileSync(file.path).subarray(0, budget).toString('utf8'); } catch { continue; }
    bytes += Buffer.byteLength(text);
    scannedFiles++;
    if (file.source === 'chat') {
      for (const line of text.split(/\r?\n/)) {
        const record = chatRecord(line);
        if (!record) continue;
        const ids = [record.fields.spk, record.fields.nm, record.speaker].filter(Boolean);
        if (ids.some(id => humanSenders.has(id))) continue;
        const isCompanion = (companionName && (record.speaker === companionName || record.fields.nm === companionName))
          || /(?:^|[\s_-])(?:coo|companion|whale)(?:$|[\s_-])|大肥鱼/i.test(`${record.speaker} ${record.fields.nm ?? ''}`);
        if (!isCompanion) continue;
        const key = record.content;
        if (seenLines.has(key)) continue;
        seenLines.add(key);
        samples.push({ text: record.content, source: file.source, date: file.date });
      }
    } else for (const sentence of sentenceParts(text)) {
      if (seenLines.has(sentence)) continue;
      seenLines.add(sentence);
      samples.push({ text: sentence, source: file.source, date: file.date });
    }
  }
  const counts = new Map(FISH_BAGU_RULES.map(rule => [rule.id, 0]));
  const snippets = [];
  const fishyCounts = new Map();
  let fishyCount = 0;
  for (const sample of samples) {
    const cleanText = redactSensitiveText(sample.text.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/\*\*/g, ''), language);
    for (const rule of FISH_BAGU_RULES) {
      const m = rule.pattern.exec(cleanText);
      if (!m) continue;
      counts.set(rule.id, counts.get(rule.id) + 1);
      if (snippets.length < 3) snippets.push({ ruleId: rule.id, label: rule[language === 'en' ? 'en' : 'zh'], hit: m[0], quote: formatSnippetQuote(cleanText, m[0], language), source: sample.source, date: sample.date });
    }
    const imagery = (sample.text.match(/沉|漂|游|浮|海底|尾巴|鳍/g) || []).length;
    if (imagery >= 3) fishyCount++;
    for (const word of new Set(sample.text.match(/沉|漂|游|浮|海底|尾巴|鳍/g) || [])) fishyCounts.set(word, (fishyCounts.get(word) || 0) + 1);
  }
  fishyCount += [...fishyCounts.values()].filter(count => count >= 3).length;
  const hitCount = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const state = samples.length < 3 ? 'insufficient' : 'ready';
  const hitRatio = samples.length > 0 ? hitCount / samples.length : 0;
  const shouldWarn = hitCount >= 3 || (hitCount >= 2 && hitRatio >= 0.05) || fishyCount >= 3;
  const status = state === 'insufficient' ? 'insufficient' : shouldWarn ? 'warn' : 'ok';
  const en = language === 'en';
  const headline = state === 'insufficient'
    ? en ? `Not enough recent local records to assess ${companionName} (${samples.length} samples).` : `近期本地记录不足，暂不能判断${companionName}的表达情况（${samples.length} 条样本）。`
    : status === 'warn'
      ? en ? `Recent records contain ${hitCount} phrase-pattern hits; review the examples in context.` : `近期记录发现 ${hitCount} 处表达模式命中，建议结合上下文查看示例。`
      : hitCount > 0
        ? (en ? `Found ${hitCount} isolated pattern match across ${samples.length} samples, below the alert threshold.` : `近期偶见 ${hitCount} 处类似表达，未触发提醒（${samples.length} 条样本）。`)
        : (en ? `No obvious phrase-pattern hits in recent records (${samples.length} samples).` : `近期记录未发现明显套话模式（${samples.length} 条样本）。`);
  const rulesSummary = FISH_BAGU_RULES.map(rule => ({ id: rule.id, label: rule[en ? 'en' : 'zh'], count: counts.get(rule.id) })).filter(row => row.count).sort((a, b) => b.count - a.count);
  return { state, status, sampleDays, scannedFiles, scannedSamples: samples.length, hitCount, fishyCount, headline, rulesSummary, snippets, limitations: en ? 'Scans only recent local saved records; it does not read private main-session archives or call a model (0 tokens).' : '仅扫描近期本地已落盘记录；不读取主会话隐私原库、不调用模型（0 Token）。' };
}

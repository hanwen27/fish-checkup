import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExtensionDiagnosis } from '../src/passive-diagnostics.mjs';
import { agentDiagnosticPack, buildReport, reportToText } from '../src/report.mjs';

for (const lang of ['zh', 'en']) {
  test(lang + ' ordinary reports preserve host warnings once and hide sensitive labels', () => {
    const report = buildReport({}, { language: lang });
    const version = { code: 'checkup-pending-restart', zh: '运行版 1.5.3，磁盘版 1.5.4。', en: 'Running 1.5.3 and installed 1.5.4.' };
    const unmounted = { code: 'world-not-mounted', zh: '小镇当前未运行。', en: 'Town is not running.' };
    const label = 'C:\\Users\\Private Name\\notes.txt';
    report.extensionDiagnosis = { warnings: [
      version, unmounted, version, { code: 'extension-load-failed', zh: label, en: label },
      { code: 'dynamic-prefix-refresh', zh: '低优先级前缀信号', en: 'Optional prefix hint' },
    ] };
    for (const mode of ['brief', 'detail']) {
      const output = reportToText(report, { language: lang, mode });
      assert.equal(output.split(version[lang]).length, 2);
      assert.ok(output.includes(unmounted[lang]));
      assert.doesNotMatch(output, /Private Name|notes\.txt/);
      assert.match(output, /加载失败|load failure/i);
      assert.equal(/低优先级前缀信号|Optional prefix hint/.test(output), mode === 'detail');
    }
  });

  const marker = lang === 'zh' ? '[已脱敏]' : '[redacted]';
  test(lang + ' AI pack removes sensitive failed-extension labels from both the summary and the warning', () => {
    const label = 'Plugin test@example.invalid API_KEY=FAKE';
    const ext = buildExtensionDiagnosis({ inventory: { status: 'ready', rows: [
      { id: 'broken', name: 'broken', enabled: false, loadFailed: true, label },
    ] } });
    const pack = agentDiagnosticPack({}, null, ext, lang);
    assert.doesNotMatch(pack, /test@example|API_KEY|FAKE/);
    assert.ok(pack.includes(marker));
    assert.match(pack, lang === 'zh' ? /加载失败/ : /load failure/i);
    assert.ok(ext.summaryZh.includes(label) && ext.summaryEn.includes(label), 'Local report remains unchanged');
  });

  test(lang + ' AI pack checks copied fields individually and keeps safe metrics and extension names', () => {
    const report = {
      sampleDays: 7,
      hardware: { overall: 91, dimensions: [
        { title: 'Stability', score: 0, state: 'warn', takeaway: 'C:\\Users\\Private Name\\my notes.txt' },
        { title: 'Latency', checkLabel: 'Cookie: id=nocopy; session=hidden-value', headline: 'Authorization: Basic hidden-password' },
      ] },
      extensionDiagnosis: {
        summaryZh: '令牌：unsafe-value', summaryEn: 'Bearer unsafe-value',
        memoryPlugins: ['鱼脑', '@scope/memory', 'Basic Memory', 'user@example.invalid', '/home/private-name/documents'],
        conflicts: [{ zh: 'file:///D:/private-dir', en: 'file:///D:/private-dir' }],
        warnings: [{ zh: '「\\\\host\\private-dir\\data」', en: '「\\\\host\\private-dir\\data」' }],
      },
    };
    const passive = {
      context: { configured: 128000, modelWindow: 256000, p90Input: 0 },
      memory: { overview: { modeLabel: 'Memory + key sk-sensitivevalue', badge: 'email@secret.example' } },
    };
    const pack = agentDiagnosticPack(report, passive, null, lang);
    assert.doesNotMatch(pack, /private|my notes|nocopy|hidden-|unsafe-value|@example|@secret|sensitivevalue/i);
    for (const safe of [marker, '91/100', 'Stability', 'Latency', '鱼脑', '@scope/memory', 'Basic Memory', '128000 / 256000 / 0']) {
      assert.ok(pack.includes(safe), safe);
    }
  });
}

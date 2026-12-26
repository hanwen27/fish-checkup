/**
 * 体检报告（World）—— 薄装配层。
 *
 * 两块分开算，永不合并：
 *   · 硬件健康：六维评分，纯本地统计，零模型。
 *   · 人格测试：鱼鱼自己答题出四字母，再用真实行为痕迹交叉验证。
 *
 * 边界：
 *   · 只读。除 dataDir/self-checkup/ 之外不写任何路径。
 */
import type { Language } from 'cortico/core/language.ts';
import type {
  ToolDef, World, WorldHost, WorldWebUiDecl, RunPhase, IncompleteTurnContext,
} from 'cortico/core/types.ts';
import type { WorldContext, WorldDefinition } from 'cortico/world.ts';
import { mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { loadBotDefaults } from './deployment.mjs';

import { collectAll } from './collect.mjs';
import { buildReport, reportToText, agentDiagnosticPack } from './report.mjs';
import { quizResultForState, pendingQuizBatch } from './quiz.mjs';
import { TOOL_SCHEMAS, makeToolHandlers, QUIZ_TOOL, SUBMIT_TOOL } from './tools.mjs';
import { pick } from './text.mjs';
import { readProfileCopy } from './profile.mjs';
import { compareProfileSignals, collectProfileSignals } from './profile-updates.mjs';
import { cardPrompt } from './card-profile.mjs';
import { DeepCheckup, deepMemoryScope, deepReportText } from './deep-checkup.mjs';
import { createBuiltinIsolatedExecutor, resolveCheckupHome, type DeepExecutor } from './deep-executor.ts';
import { readJsonFile } from './deployment.mjs';
import { CooperativeCheckup } from './cooperative-checkup.mjs';
import type { CooperativeHost } from './cooperative-host.ts';
import { collectPassiveDiagnostics, passiveReportText, buildExtensionDiagnosis } from './passive-diagnostics.mjs';
import { DEFAULT_HEAVY_PROMPT_PCT, promptThreshold } from './prompt-load.mjs';
import { buildMentalPack, collectMentalOverview, collectRuntimePromptStats, runMentalDeepScan } from './mental-checkup.mjs';
import { buildFishWatch } from './fish-watch.mjs';
import { buildOperationalQa } from './operational-qa.mjs';

export const CHECKUP_ID = 'self-checkup';

const PANEL_PALETTES = ['auto', 'navigator-dark', 'mint-dark', 'mint-light', 'crab-daisy-light'] as const;
const QA_TONES = ['balanced', 'gentle', 'strict'] as const;

export interface CheckupSection {
  enabled: boolean;
  sampleDays?: number;
  quizEnabled?: boolean;
  panelPalette?: typeof PANEL_PALETTES[number];
  critGridDefaultOpen?: boolean;
  showFishBagu?: boolean;
  scheduledReminder?: boolean;
  heavyPromptPct?: number;
  qaTone?: typeof QA_TONES[number];
}

export const CHECKUP_DEFAULTS: Required<CheckupSection> = {
  enabled: false,
  sampleDays: 7,
  quizEnabled: true,
  panelPalette: 'auto',
  critGridDefaultOpen: true,
  showFishBagu: true,
  scheduledReminder: false,
  heavyPromptPct: DEFAULT_HEAVY_PROMPT_PCT,
  qaTone: 'balanced',
};

type Snapshot = ReturnType<typeof collectAll>;

interface QuizState {
  batch1?: { answers: { id: string; option: string }[]; at: number };
  batch2?: { answers: { id: string; option: string }[]; at: number };
  result?: Record<string, unknown> | null;
  takenAt?: number;
  creative?: Record<string, unknown>;
  creativeAt?: number;
  creativeRequestedAt?: number;
  profileSeen?: { observedAt: number; signals: ReturnType<typeof collectProfileSignals> };
  profileCard?: Partial<Record<'zh' | 'en', { key: string; copy: { title: string; label: string; description: string; tags: string[] } }>>;
}

const CACHE_TTL_MS = 60_000;
const MIN_GAP_MS = 24 * 3600_000;

export class CheckupWorld implements World {
  readonly id = CHECKUP_ID;
  private host: WorldHost | null = null;
  private readonly cfg: CheckupSection;
  private readonly botDir: string;
  private readonly dataDir: string;
  private readonly homeDir: string;
  private readonly memoryDir: string;
  private readonly botName: string;
  private readonly packageDir?: string;
  private botDefaults?: { context?: unknown; rounds?: unknown; paths?: unknown };
  private readonly timezone?: string;
  private readonly profileCopyCache = new Map<string, { key: string; copy: Promise<unknown> }>();
  private readonly stateDirOverride: string | null;
  private cache: { snapshot: Snapshot | null; at: number; key: string } = { snapshot: null, at: 0, key: '' };
  private quiz: QuizState = {};
  private creativePending = false;
  private readonly deepExecutor: DeepExecutor;
  private readonly deep: DeepCheckup;
  private readonly cooperative: CooperativeCheckup;
  private passiveCache: { at: number; report: ReturnType<typeof collectPassiveDiagnostics> } | null = null;
  private passiveInventoryState: unknown = null;
  private inventoryReadAt = Date.now();
  private activeWebPort: number | null = null;
  private mentalLastResult: unknown = null;
  private mentalBusy = false;
  private mentalAbort: AbortController | null = null;
  private readonly live = {
    phases: 0,
    backoffs: 0,
    handoffs: 0,
    truncations: 0,
    lastState: 'idle',
    lastAt: 0,
    toolCalls: new Map<string, number>(),
  };

  constructor(opts: {
    cfg: CheckupSection;
    botDir: string;
    dataDir: string;
    homeDir?: string;
    memoryDir: string;
    botName?: string;
    packageDir?: string;
    timezone?: string;
    /** 覆盖状态目录，仅供测试/冒烟用；正常装配不传，落 dataDir/self-checkup。 */
    stateDirOverride?: string;
    deepExecutor?: DeepExecutor;
    /** Explicit COO host adapter; no adapter means this layer stays unavailable. */
    cooperativeHost?: CooperativeHost;
  }) {
    this.cfg = opts.cfg;
    this.botDir = opts.botDir;
    this.dataDir = opts.dataDir;
    this.homeDir = resolveCheckupHome(opts.dataDir, opts.homeDir, opts.botDir);
    this.memoryDir = opts.memoryDir;
    this.botName = opts.botName ?? '';
    this.packageDir = opts.packageDir;
    this.timezone = opts.timezone;
    this.stateDirOverride = opts.stateDirOverride ?? null;
    this.deepExecutor = opts.deepExecutor ?? createBuiltinIsolatedExecutor({ dataDir: this.dataDir, homeDir: this.homeDir, botDir: this.botDir });
    this.deep = new DeepCheckup({
      executor: this.deepExecutor,
      timezone: this.timezone,
      model: () => this.modelName(),
      contextWindow: () => this.contextWindow(),
      stateDir: this.stateDir(),
    });
    this.cooperative = new CooperativeCheckup({ host: opts.cooperativeHost, stateDir: this.stateDir() });
  }

  /* ------------------------------------------------------------- 生命周期 */

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.deep.open();
    try {
      this.botDefaults = await loadBotDefaults(this.packageDir, this.botDir);
    } catch {
      // 默认值不可用时，部署覆盖和其他报告来源仍能使用。
      this.botDefaults = undefined;
    }
    this.quiz = this.loadQuizState();
    host.log.info('体检报告已挂载', { sampleDays: this.sampleDays(), quizTaken: !!this.quiz.takenAt });
  }

  async stop(): Promise<void> {
    this.mentalAbort?.abort();
    this.mentalAbort = null;
    this.mentalBusy = false;
    this.deep.close();
    this.cooperative.close();
    await this.deep.task;
    await this.cooperative.task;
    this.host = null;
  }

  /** 契约要求：同步、零耗时。只记内存，不碰磁盘。 */
  onRunPhase(phase: RunPhase): void {
    this.live.phases += 1;
    const prev = this.live.lastState;
    if (phase.state === 'backoff' && prev !== 'backoff') this.live.backoffs += 1;
    if (phase.state === 'handoff' && prev !== 'handoff') this.live.handoffs += 1;
    this.live.lastState = phase.state;
    this.live.lastAt = Date.now();
    for (const name of phase.running ?? []) {
      this.live.toolCalls.set(name, (this.live.toolCalls.get(name) ?? 0) + 1);
    }
  }

  onTurnEnded(context?: IncompleteTurnContext): void {
    if (context?.kind === 'response-incomplete') this.live.truncations += 1;
  }

  /* ------------------------------------------------------------- 采集 */

  private sampleDays(): number {
    const n = Number(this.cfg?.sampleDays);
    return Number.isFinite(n) && n >= 1 && n <= 90 ? Math.round(n) : 7;
  }

  /** 快照按关键文件的 size+mtime 做键，60 秒内或键未变就复用。 */
  private snapshot(): Snapshot {
    const now = Date.now();
    const key = this.cacheKey();
    if (this.cache.snapshot && now - this.cache.at < CACHE_TTL_MS && this.cache.key === key) {
      return this.cache.snapshot;
    }
    const snap = collectAll({
      botDir: this.botDir,
      dataDir: this.dataDir,
      memoryDir: this.memoryDir,
      sampleDays: this.sampleDays(),
      timezone: this.timezone,
      botDefaults: this.botDefaults,
    });
    this.cache = { snapshot: snap, at: now, key };
    return snap;
  }

  private cacheKey(): string {
    const logDir = this.cache.snapshot?.memory?.path ?? join(this.memoryDir, 'memory');
    const paths = [
      join(this.dataDir, 'usage.jsonl'),
      join(logDir, 'entries.jsonl'),
      join(logDir, 'retrieve.jsonl'),
      join(logDir, 'decisions.jsonl'),
      join(logDir, 'emotions.jsonl'),
      join(this.botDir, 'config.json'),
    ];
    return paths.map((p) => {
      try {
        const st = statSync(p);
        return `${st.size}:${Math.round(st.mtimeMs)}`;
      } catch {
        return 'x';
      }
    }).join('|');
  }

  private contextWindow(): number | null {
    try {
      const w = this.host?.modelFacts?.contextWindow?.();
      return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null;
    } catch {
      return null;
    }
  }

  private modelName(): string | null {
    try {
      return this.host?.modelFacts?.model?.() ?? null;
    } catch {
      return null;
    }
  }

  /* ------------------------------------------------------------- 人格状态 */

  private stateDir(): string {
    if (this.stateDirOverride) return this.stateDirOverride;
    return join(this.dataDir, 'self-checkup');
  }

  private stateFile(): string {
    return join(this.stateDir(), 'results.json');
  }

  private loadQuizState(): QuizState {
    try {
      const raw = JSON.parse(readFileSync(this.stateFile(), 'utf8')) as QuizState;
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  private saveQuizState(next: QuizState): void {
    const keep: QuizState = {
      batch1: next.batch1,
      batch2: next.batch2,
      result: next.result ?? null,
      takenAt: next.takenAt,
      creative: next.creative,
      creativeAt: next.creativeAt,
      creativeRequestedAt: next.creativeRequestedAt,
      profileCard: next.profileCard,
      profileSeen: next.profileSeen ?? this.quiz.profileSeen,
    };
    try {
      mkdirSync(this.stateDir(), { recursive: true });
      const tmp = `${this.stateFile()}.tmp`;
      writeFileSync(tmp, JSON.stringify(keep, null, 2), 'utf8');
      renameSync(tmp, this.stateFile());
      this.quiz = keep;
    } catch (err) {
      this.host?.log.warn('体检报告：保存测验结果失败', { err: String(err) });
    }
  }

  /* ------------------------------------------------------------- 契约 */

  /** 不进系统前缀：体检是鱼鱼需要时去调的东西，不是每轮都要背的常识。 */
  envPromptVars(): Record<string, string> | null {
    return null;
  }

  tools(): ToolDef[] {
    if (this.cfg?.enabled === false) return [];
    const handlers = this.handlers();
    return TOOL_SCHEMAS
      .filter((s) => ((s.name === QUIZ_TOOL || s.name === SUBMIT_TOOL) ? this.cfg?.quizEnabled !== false : true))
      .map((schema) => ({
        name: schema.name,
        description: schema.description,
        parameters: schema.parameters,
        tags: schema.tags,
        handler: async (args: Record<string, unknown>) => {
          const fn = handlers[schema.name];
          const out = fn ? fn(args) : { ok: false, error: `no handler for ${schema.name}` };
          return { text: JSON.stringify(out, null, 2) };
        },
      })) as unknown as ToolDef[];
  }

  private handlers() {
    return makeToolHandlers({
      snapshot: () => this.snapshot(),
      contextWindow: () => this.contextWindow(),
      quizState: () => this.quiz as never,
      saveQuizState: (next: never) => this.saveQuizState(next as unknown as QuizState),
      language: () => 'zh',
      now: () => new Date(),
    });
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const lang = pick(language);
    const report = this.report(lang);
    const hw = report.hardware;
    const per = report.personality;
    const problems = report.problems.length;
    const recentCount = per.profile.recent.filter((row) => !row.empty).length;

    return {
      label: lang === 'zh' ? '体检报告' : 'Checkup',
      lamps: [
        {
          label: lang === 'zh' ? '主循环' : 'Loop',
          state: this.live.lastState === 'backoff' ? 'error' : this.live.lastState === 'handoff' ? 'loading' : 'online',
          hint: this.live.lastState,
        },
        {
          label: lang === 'zh' ? '模型' : 'Model',
          state: this.modelName() ? 'online' : 'offline',
          hint: this.modelName() ?? '',
        },
        {
          label: lang === 'zh' ? '数据' : 'Data',
          state: problems === 0 ? 'online' : 'loading',
          hint: problems === 0 ? '' : `${problems} 项读不到`,
        },
        {
          label: lang === 'zh' ? '硬件' : 'Hardware',
          state: hw.overall === null ? 'offline' : hw.levelKey === 'poor' ? 'error' : hw.levelKey === 'solid' ? 'online' : 'loading',
          hint: hw.overall === null ? '' : `${hw.overall} ${hw.level}`,
        },
        {
          label: lang === 'zh' ? '心理健康' : 'Wellbeing',
          state: per.profile.change ? 'loading' : recentCount ? 'online' : 'offline',
          hint: per.profile.change
            ? (lang === 'zh' ? '有新发现' : 'A new observation')
            : recentCount
              ? (lang === 'zh' ? `${recentCount} 条近期观察` : `${recentCount} recent observations`)
              : (lang === 'zh' ? '近期记录不足' : 'not enough recent records'),
        },
      ],
      badges: [
        ...(hw.overall !== null ? [{ label: lang === 'zh' ? '硬件' : 'HW', value: `${hw.overall} ${hw.level}`, tone: 'plain' as const }] : []),
        ...(per.profile.change ? [{ label: lang === 'zh' ? '心理健康' : 'Wellbeing', value: lang === 'zh' ? '有新发现' : 'New observation', tone: 'plain' as const }] : []),
      ],
      panels: [
        {
          id: 'hardware',
          title: lang === 'zh' ? '运行健康' : 'Operational health',
          description: lang === 'zh' ? '总览、Token 消耗、记忆状态与上下文适配' : 'Overview, token usage, memory status and context fit',
          getMethods: ['report', 'passiveReport', 'passiveText', 'methodReport', 'methodText', 'operationalQa'],
        },
        {
          id: 'persona',
          title: lang === 'zh' ? '心理健康' : 'Wellbeing',
          description: lang === 'zh'
            ? '温柔心理体检（认知负担与无打扰深层排查）、性格画像与奇遇小测'
            : 'Gentle wellbeing checkup, cognitive load, personality profile and curiosity quiz',
          getMethods: ['report', 'mentalOverview', 'mentalStatus', 'fishWatch', 'methodReport', 'methodText'],
        },
        {
          id: 'deep-checkup',
          title: lang === 'zh' ? '深度体检' : 'Deep checkup',
          description: lang === 'zh'
            ? '在明确预算与数据边界后，主动抽样检查当前模型和配置'
            : 'Actively sample the current model and setup within a disclosed budget',
          getMethods: ['deepStatus', 'deepText', 'cooperativeStatus', 'cooperativeText', 'methodReport', 'methodText'],
        },
      ],
      invoke: (panel: string, method: string, args: unknown[]) => this.invoke(panel, method, args),
      config: [{
        id: `world:${CHECKUP_ID}:appearance`,
        owner: `world:${CHECKUP_ID}`,
        schema: {
          type: 'object',
          title: lang === 'zh' ? '外观与主题' : 'Appearance & Theme',
          properties: {
            [`worlds.${CHECKUP_ID}.panelPalette`]: {
              type: 'string',
              title: lang === 'zh' ? '面板配色' : 'Panel palette',
              description: lang === 'zh' ? '自动跟随宿主主题，也可选择领航员深色、薄荷深色、薄荷浅色或螃蟹雏菊浅色。' : 'Follow the host theme automatically, or choose Navigator Dark, Mint Dark, Mint Light, or Crab Daisy Light.',
              enum: [...PANEL_PALETTES],
              default: CHECKUP_DEFAULTS.panelPalette,
              'x-hot': true,
            },
            [`worlds.${CHECKUP_ID}.critGridDefaultOpen`]: {
              type: 'boolean',
              title: lang === 'zh' ? '默认展开关键指标' : 'Expand key metrics by default',
              description: lang === 'zh' ? '打开体检面板时展开关键指标网格。' : 'Expand the key metrics grid when opening the checkup panel.',
              default: CHECKUP_DEFAULTS.critGridDefaultOpen,
              'x-hot': true,
            },
            [`worlds.${CHECKUP_ID}.showFishBagu`]: {
              type: 'boolean',
              title: lang === 'zh' ? '显示鱼鱼八卦' : 'Show Fish Bagu',
              description: lang === 'zh' ? '在心理体检页显示鱼鱼八卦。' : 'Show Fish Bagu on the wellbeing checkup page.',
              default: CHECKUP_DEFAULTS.showFishBagu,
              'x-hot': true,
            },
          },
        },
      }, {
        id: `world:${CHECKUP_ID}`,
        owner: `world:${CHECKUP_ID}`,
        schema: {
          type: 'object',
          title: lang === 'zh' ? '采样与测验' : 'Sampling & Quiz',
          description: lang === 'zh' ? '统计窗口决定看最近多少天的数据。' : 'The window controls how many days are summarised.',
          // 键必须是配置里的完整点分路径——框架按这个读取和写回，写短名会落到 config.json 顶层。
          properties: {
            [`worlds.${CHECKUP_ID}.sampleDays`]: {
              type: 'integer',
              title: lang === 'zh' ? '统计窗口（天）' : 'Window (days)',
              minimum: 1,
              maximum: 90,
              multipleOf: 1,
              'x-suffix': lang === 'zh' ? '天' : 'days',
              'x-hot': true,
            },
            [`worlds.${CHECKUP_ID}.quizEnabled`]: {
              type: 'boolean',
              title: lang === 'zh' ? '允许奇遇小测' : 'Allow the curiosity quiz',
              description: lang === 'zh' ? '关掉后鱼鱼拿不到题，面板也不发起测验。' : 'When off, Coo cannot fetch items and the panel will not start a test.',
              'x-hot': true,
            },
            [`worlds.${CHECKUP_ID}.scheduledReminder`]: {
              type: 'boolean',
              title: lang === 'zh' ? '定时提醒体检' : 'Scheduled checkup reminder',
              description: lang === 'zh' ? '默认关闭。开启后会周期性提醒你做体检。' : 'Off by default. Turn on to receive periodic checkup reminders.',
              default: CHECKUP_DEFAULTS.scheduledReminder,
              'x-hot': true,
            },
          },
        },
      }, {
        id: `world:${CHECKUP_ID}:sensitivity`,
        owner: `world:${CHECKUP_ID}`,
        schema: {
          type: 'object',
          title: lang === 'zh' ? '体检提醒灵敏度' : 'Checkup Alert Sensitivity',
          properties: {
            [`worlds.${CHECKUP_ID}.heavyPromptPct`]: {
              type: 'integer',
              title: lang === 'zh' ? '提示词负担阈值' : 'Prompt load threshold',
              description: lang === 'zh' ? '提示词占上下文窗口的比例达到此值时，标记为负担较重。' : 'Flag prompt load as heavy when it reaches this percentage of the context window.',
              minimum: 8,
              maximum: 60,
              multipleOf: 1,
              default: CHECKUP_DEFAULTS.heavyPromptPct,
              'x-suffix': '%',
              'x-hot': true,
            },
            [`worlds.${CHECKUP_ID}.qaTone`]: {
              type: 'string',
              title: lang === 'zh' ? '体检问答语气' : 'Checkup Q&A tone',
              description: lang === 'zh' ? '选择均衡、温和或严格的提醒语气。' : 'Choose a balanced, gentle, or strict tone for checkup guidance.',
              enum: [...QA_TONES],
              default: CHECKUP_DEFAULTS.qaTone,
              'x-hot': true,
            },
          },
        },
      }],
    };
  }

  async invoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (panel === 'hardware' && method === 'operationalQa') {
      const lang = pick(String(args?.[0] ?? 'zh'));
      const runtimePrompts = await this.readRuntimePrompts();
      const report = this.report(lang);
      const passive = this.passiveReport();
      const runtimeStats = collectRuntimePromptStats(runtimePrompts, lang, null, this.contextWindow(), report.uiPrefs.heavyPromptPct);
      const qa = buildOperationalQa({ report, passive, runtimeStats, language: lang });
      return { ok: true, qa };
    }
    if (['hardware', 'persona', 'deep-checkup'].includes(panel) && ['methodReport', 'methodText', 'methodRefresh'].includes(method)) {
      return this.invoke('method', ({ methodReport: 'report', methodText: 'text', methodRefresh: 'refresh' } as Record<string, string>)[method], args);
    }
    if ((panel === 'hardware' && ['passiveReport', 'passiveText', 'passiveInventory'].includes(method)) || ['tokens', 'memory-coverage', 'context-fit'].includes(panel)) {
      if (method === 'passiveReport') {
        if (this.inventoryStale() || args?.[0] === true) await this.readHostInventory();
        return { ok: true, report: this.passiveReport(args?.[0] === true) };
      }
      if (method === 'passiveText') {
        if (this.inventoryStale()) await this.readHostInventory();
        return { ok: true, text: passiveReportText(this.passiveReport()) };
      }
      if (method === 'passiveInventory') {
        const result = await this.readHostInventory();
        return { ok: result.ok, error: result.error };
      }
      return { ok: false, error: 'unknown-passive-method' };
    }
    if (panel === 'deep-checkup') {
      if (method === 'agentPack') return this.invoke('hardware', 'agentPack', args);
      if (method === 'deepStatus') {
        if (this.inventoryStale()) await this.readHostInventory();
        const st = this.deep.status();
        const scope = deepMemoryScope(this.passiveInventoryState);
        return { ...st, memoryScope: scope, ...(st.report ? { report: { ...st.report, memoryScope: scope } } : {}) };
      }
      if (method === 'deepPreflight') {
        if (this.inventoryStale()) await this.readHostInventory();
        const pf = this.deep.preflight(args?.[0] ?? {});
        return { ...pf, memoryScope: deepMemoryScope(this.passiveInventoryState) };
      }
      if (method === 'deepStart') {
        if (['running', 'stopping'].includes(this.cooperative.status().run?.state ?? '')) return { ok: false, error: 'already-running' };
        return this.deep.start(args?.[0] ?? {});
      }
      if (method === 'deepStop') return this.deep.stop();
      if (method === 'deepReviewUsage') return this.deep.reviewUsage(args?.[0]);
      if (method === 'deepText') {
        if (this.inventoryStale()) await this.readHostInventory();
        this.deep.refreshJournal();
        const run = this.deep.run;
        if (this.deep.loadError) return { ok: false, error: 'storage-invalid' };
        if (args?.[0] !== undefined && args[0] !== run?.id) return { ok: false, error: 'storage-changed' };
        return { ok: true, text: deepReportText(run, this.passiveInventoryState, this.timezone) };
      }
      if (method === 'cooperativeStatus') return this.cooperative.status();
      if (method === 'cooperativeInventory') return this.readHostInventory();
      if (method === 'cooperativePreflight') {
        if (['running', 'stopping'].includes(this.deep.status().run?.state ?? '')) return { ok: true, ready: false, error: 'already-running', plan: null };
        return this.cooperative.preflight(args?.[0] ?? {});
      }
      if (method === 'cooperativeStart') {
        if (['running', 'stopping'].includes(this.deep.status().run?.state ?? '')) return { ok: false, error: 'already-running' };
        return this.cooperative.start(args?.[0] ?? {});
      }
      if (method === 'cooperativeStop') return this.cooperative.stop();
      if (method === 'cooperativeText') return this.cooperative.text();
      return { ok: false, error: 'unknown-deep-method' };
    }
    if (method === 'refresh') {
      this.cache = { snapshot: null, at: 0, key: '' };
      this.passiveInventoryState = null;
      this.passiveCache = null;
      return { ok: true };
    }
    if (method === 'report') {
      if (this.inventoryStale()) await this.readHostInventory().catch(() => null);
      const report = this.report(pick(String(args?.[0] ?? 'zh')));
      if (panel === 'persona' && this.host?.cognition && !('custom' in report.personality.profile) && (report.personality.profile.cues?.length || report.personality.profile.recent.some((row) => !row.empty))) {
        Object.assign(report.personality.profile, { canGenerate: true });
      }
      return { ok: true, report };
    }
    if (panel === 'persona' && method === 'mentalOverview') {
      const lang = pick(String(args?.[0] ?? 'zh'));
      const runtimePrompts = await this.readRuntimePrompts();
      let companionName = '';
      try {
        const compCfg = readJsonFile(join(this.homeDir, 'companion', 'config.json'));
        companionName = String(compCfg?.displayName ?? '').trim();
      } catch {}
      const contextWindow = this.contextWindow();
      const { personality, uiPrefs } = this.report(lang);
      const overview = collectMentalOverview({
        workspaceDir: this.memoryDir,
        snapshot: this.safeSnapshot(),
        inventory: this.passiveInventoryState,
        executor: this.deepExecutor,
        runtimePrompts,
        companionName: companionName || undefined,
        contextWindow,
        heavyPromptPct: uiPrefs.heavyPromptPct,
        personality,
        language: lang,
      });
      return { ...overview, uiPrefs };
    }
    if (panel === 'persona' && method === 'fishWatch') {
      const lang = pick(String(args?.[0] ?? 'zh'));
      let companionName = '';
      try {
        const compCfg = readJsonFile(join(this.homeDir, 'companion', 'config.json'));
        companionName = String(compCfg?.displayName ?? '').trim();
      } catch {}
      const snap = this.safeSnapshot();
      const runtimePrompts = await this.readRuntimePrompts();
      const { personality, uiPrefs } = this.report(lang);
      const mentalOverview = collectMentalOverview({
        workspaceDir: this.memoryDir,
        snapshot: snap,
        inventory: this.passiveInventoryState,
        executor: this.deepExecutor,
        runtimePrompts,
        companionName: companionName || this.botName || 'Coo',
        contextWindow: this.contextWindow(),
        heavyPromptPct: uiPrefs.heavyPromptPct,
        personality,
        language: lang,
      });
      const watch = buildFishWatch({
        timezone: this.timezone,
        workspaceDir: this.memoryDir,
        snapshot: snap,
        personality,
        mentalOverview,
        companionName: companionName || this.botName || 'Coo',
        language: lang,
      });
      return { ok: true, watch, uiPrefs };
    }
    if (panel === 'persona' && method === 'mentalStatus') {
      return { ok: true, busy: this.mentalBusy, lastResult: this.mentalLastResult };
    }
    if (panel === 'persona' && method === 'mentalBuildPack') {
      const payload = (args?.[0] ?? {}) as { selectedIds?: unknown; language?: unknown };
      const lang = pick(String(payload.language ?? 'zh'));
      const runtimePrompts = await this.readRuntimePrompts();
      return buildMentalPack({ workspaceDir: this.memoryDir, selectedIds: payload.selectedIds as string[], runtimePrompts, language: lang });
    }
    if (panel === 'persona' && method === 'mentalDeepScan') {
      const payload = (args?.[0] ?? {}) as { selectedIds?: unknown; accepted?: unknown; language?: unknown };
      if (this.mentalBusy || ['running', 'stopping'].includes(this.deep.status().run?.state ?? '') || ['running', 'stopping'].includes(this.cooperative.status().run?.state ?? '')) {
        return { ok: false, error: 'already-running' };
      }
      if (payload.accepted !== true) return { ok: false, error: 'consent-required' };
      const lang = pick(String(payload.language ?? 'zh'));
      const runtimePrompts = await this.readRuntimePrompts();
      this.mentalBusy = true;
      this.mentalAbort = new AbortController();
      try {
        const res = await runMentalDeepScan({
          workspaceDir: this.memoryDir,
          selectedIds: payload.selectedIds as string[],
          accepted: true,
          language: lang,
          executor: this.deepExecutor,
          runtimePrompts,
          signal: this.mentalAbort.signal,
        });
        if (res.ok) this.mentalLastResult = res;
        return res;
      } finally {
        this.mentalBusy = false;
        this.mentalAbort = null;
      }
    }
    if (panel === 'persona' && method === 'profileSeen') {
      const { profile } = this.report(pick(String(args?.[0] ?? 'zh'))).personality;
      if (profile.seenKey !== args?.[1]) return { ok: false, error: 'stale' };
      if (profile.hasBaseline && !profile.change) return { ok: true };
      const profileSeen = { observedAt: Date.now(), signals: profile.signals };
      this.saveQuizState({ ...this.quiz, profileSeen });
      return { ok: this.quiz.profileSeen === profileSeen };
    }
    if (panel === 'persona' && (method === 'cardPrompt' || method === 'saveProfileCard')) {
      const lang = pick(String(args?.[0] ?? 'zh'));
      const { profile } = this.report(lang).personality;
      const rows = profile.recent.filter((row) => !row.empty);
      const key = profile.copyKey;
      if (method === 'cardPrompt') return { ok: true, key, prompt: cardPrompt(profile, lang) };
      if ((!rows.length && !profile.cues?.length) || key !== args?.[1]) return { ok: false, error: 'stale' };
      const text = args?.[2];
      if (typeof text !== 'string' || text.length > 4000) return { ok: false, error: 'invalid' };
      const copy = readProfileCopy(text, rows.map(({ id }) => id), profile.candidates);
      if (!copy || !('tags' in copy)) return { ok: false, error: 'invalid' };
      this.saveQuizState({ ...this.quiz, profileCard: { ...this.quiz.profileCard, [lang]: { key, copy } } });
      return { ok: this.quiz.profileCard?.[lang]?.copy === copy };
    }
    if (panel === 'persona' && method === 'profileCopy') {
      const lang = pick(String(args?.[0] ?? 'zh'));
      return { ok: true, copy: await this.profileCopy(lang, String(args?.[1] ?? '')) };
    }
    if (method === 'text') {
      return { ok: true, text: reportToText(this.report('zh')) };
    }
    if (method === 'agentPack') {
      if (this.inventoryStale()) await this.readHostInventory().catch(() => null);
      const lang = pick(String(args?.[0] ?? 'zh'));
      const r = this.report(lang);
      const passive = this.passiveReport();
      return { ok: true, text: agentDiagnosticPack(r, passive, r.extensionDiagnosis, lang) };
    }
    if (panel === 'persona' && method === 'startCreative') {
      if (!this.host) return { ok: false, error: 'world not mounted' };
      if (this.cfg?.quizEnabled === false) return { ok: false, error: 'quiz-disabled' };
      const now = Date.now();
      const lastRequested = this.quiz.creativeRequestedAt ?? 0;
      if (this.creativePending || (lastRequested > 0 && now - lastRequested < 10 * 60_000)) {
        return { ok: false, error: 'already-requested', lastAt: lastRequested };
      }
      const last = this.quiz.creativeAt;
      if (last && now - last < MIN_GAP_MS) return { ok: false, error: 'taken-recently', lastAt: last };
      this.creativePending = true;
      try {
        await this.host.pushEvent({
          type: 'checkup.quiz-request',
          text: `这是小鱼彩蛋邀请，只做创作题：用 ${QUIZ_TOOL} 取 batch=3，按自己的想法自由回答，再用 ${SUBMIT_TOOL} 提交 batch=3，每项填 id 和 response。不要重做 batch=1/2；创作不改变人格四轴。`,
          origin: 'internal',
          tags: ['system'],
        });
        this.saveQuizState({ ...this.quiz, creativeRequestedAt: Date.now() });
        return { ok: true, started: true };
      } finally {
        this.creativePending = false;
      }
    }
    if (method === 'startQuiz') {
      if (!this.host) return { ok: false, error: 'world not mounted' };
      if (this.cfg?.quizEnabled === false) return { ok: false, error: 'quiz-disabled' };
      const last = this.quiz.takenAt ?? 0;
      if (Date.now() - last < MIN_GAP_MS) return { ok: false, error: 'taken-recently', lastAt: last };
      await this.host.pushEvent({
        type: 'checkup.quiz-request',
        text:
          `该做一次人格体检了。先调 ${QUIZ_TOOL} 拿 batch=1 的题，按本心选，别照着自己的档案选；`
          + `答完用 ${SUBMIT_TOOL} 交，然后再取 batch=2。`,
        origin: 'internal',
        tags: ['system'],
      });
      return { ok: true, started: true };
    }
    if (method === 'behavior') {
      return { ok: true, behavior: this.report('zh').personality };
    }
    return { ok: false, error: `unknown method: ${panel}/${method}` };
  }

  shutdownVerification(language: Language = 'zh') {
    return [{
      key: 'read-only',
      label: language === 'zh' ? '只读' : 'Read-only',
      status: 'verified-ended' as const,
      detail: language === 'zh'
        ? `除 ${this.stateDir()} 之外没有写过任何文件`
        : `No writes outside ${this.stateDir()}`,
      manualAction: '',
    }];
  }

  /* ------------------------------------------------------------- 内部 */

  private async profileCopy(lang: 'zh' | 'en', expectedKey: string): Promise<unknown> {
    const cognition = this.host?.cognition;
    if (!cognition) return null;
    const { profile } = this.report(lang).personality;
    const rows = profile.recent.filter((row) => !row.empty).map(({ id, summary }) => [id, summary]);
    const key = profile.copyKey;
    if (key !== expectedKey || (!rows.length && !profile.cues?.length)) return null;
    const cached = this.profileCopyCache.get(lang);
    if (cached?.key === key) return cached.copy;
    const brief = cardPrompt(profile, lang);
    const copy = Promise.resolve().then(() => cognition.request({ brief, tools: [], hint: { rounds: 1 } }))
      .then((result) => 'text' in result ? readProfileCopy(result.text, rows.map(([id]) => id), profile.candidates) : null)
      .catch(() => null);
    this.profileCopyCache.set(lang, { key, copy });
    return copy;
  }

  // Inventory provides enablement, not evidence of prefix injection.
  private enabledExtensionNames(): string[] {
    const rows = this.passiveInventoryState?.rows;
    if (!Array.isArray(rows)) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const row of rows as Array<Record<string, unknown>>) {
      if (row?.enabled !== true) continue;
      const id = String(row?.id ?? '').trim();
      const name = String(row?.name ?? '').trim();
      if (id === 'self-checkup' || name === 'cortico-world-self-checkup') continue;
      const label = String(row?.label ?? (id || name)).trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      names.push(label);
    }
    return names;
  }

  private uiPrefs() {
    let saved: Partial<CheckupSection> | undefined;
    try {
      saved = readJsonFile(join(this.botDir, 'config.json'))?.worlds?.[CHECKUP_ID];
    } catch {}
    return {
      panelPalette: saved?.panelPalette ?? this.cfg.panelPalette ?? CHECKUP_DEFAULTS.panelPalette,
      critGridDefaultOpen: saved?.critGridDefaultOpen ?? this.cfg.critGridDefaultOpen ?? CHECKUP_DEFAULTS.critGridDefaultOpen,
      showFishBagu: saved?.showFishBagu ?? this.cfg.showFishBagu ?? CHECKUP_DEFAULTS.showFishBagu,
      scheduledReminder: saved?.scheduledReminder ?? this.cfg.scheduledReminder ?? CHECKUP_DEFAULTS.scheduledReminder,
      heavyPromptPct: promptThreshold(saved?.heavyPromptPct ?? this.cfg.heavyPromptPct),
      qaTone: saved?.qaTone ?? this.cfg.qaTone ?? CHECKUP_DEFAULTS.qaTone,
    };
  }

  private report(lang: 'zh' | 'en') {
    const quizResult = quizResultForState(this.quiz, 'zh');
    const report = buildReport(this.safeSnapshot(), {
      contextWindow: this.contextWindow(),
      quizResult,
      pendingBatch: pendingQuizBatch(this.quiz),
      creativeResult: this.quiz.creative ?? null,
      language: lang,
      quizTakenAt: quizResult ? this.quiz.takenAt ?? null : null,
      enabledExtensions: this.enabledExtensionNames(),
      live: {
        phases: this.live.phases,
        backoffs: this.live.backoffs,
        handoffs: this.live.handoffs,
        truncations: this.live.truncations,
        lastState: this.live.lastState,
        lastAt: this.live.lastAt,
        topTools: [...this.live.toolCalls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
      },
    });
    const profile = report.personality.profile;
    const saved = this.quiz.profileCard?.[lang];
    const key = profile.copyKey;
    if (saved && (saved.key === key || saved.key === profile.legacyCopyKey)) Object.assign(profile, {
      title: saved.copy.title, label: saved.copy.label, description: saved.copy.description,
      tags: saved.copy.tags, custom: true,
    });
    Object.assign(profile, { name: this.botName });
    const seen = this.quiz.profileSeen;
    const followup = {
      change: compareProfileSignals(seen, profile.signals, lang),
      hasBaseline: Array.isArray(seen?.signals),
      seenKey: JSON.stringify(profile.signals.map(({ kind, key }) => [kind, key])),
    };
    const passive = this.passiveReport();
    const extensionDiagnosis = buildExtensionDiagnosis({
      inventory: this.passiveInventoryState ?? this.cooperative.status().inventory,
      activity: passive?.activity,
    });
    return { ...report, extensionDiagnosis, personality: { ...report.personality, profile: { ...profile, ...followup } }, uiPrefs: this.uiPrefs() };
  }

  private async readRuntimePrompts(): Promise<{ prompts: unknown[]; worlds: unknown[] } | null> {
    // A different instance can take the same port before the report cache expires.
    await this.readHostInventory();
    const port = this.activeWebPort;
    if (port === null) return null;
    try {
      const [pRes, wRes] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/prompts`, { signal: AbortSignal.timeout(1500), redirect: 'error' }),
        fetch(`http://127.0.0.1:${port}/api/worlds`, { signal: AbortSignal.timeout(1500), redirect: 'error' }).catch(() => null),
      ]);
      if (!pRes.ok) return null;
      const pJson: any = await pRes.json();
      const wJson: any = wRes?.ok ? await wRes.json().catch(() => null) : null;
      return {
        prompts: Array.isArray(pJson?.prompts) ? pJson.prompts : [],
        worlds: Array.isArray(wJson?.worlds) ? wJson.worlds : [],
      };
    } catch { return null; }
  }

  private configuredWebPort(): number | null {
    try {
      const configured = readJsonFile(join(this.homeDir, 'companion', 'config.json'))?.web?.port;
      return Number.isInteger(configured) && configured > 0 && configured <= 65535 ? configured : null;
    } catch { return null; }
  }

  private async discoverWebPort(): Promise<{ port: number; value: any }> {
    const configured = this.configuredWebPort();
    const primary = configured ?? this.activeWebPort ?? 17788;
    const localDirs = [join(this.homeDir, 'extensions'), join(dirname(this.homeDir), 'extensions')];
    const request = async (port: number, timeout: number) => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/extensions`, { signal: AbortSignal.timeout(timeout), redirect: 'error' });
        if (!response.ok) return null;
        const value: any = await response.json();
        // Every installation can have self-checkup. Match the host's extensions
        // root, never the linked package path shared by the two installations.
        if (value?.dir != null && (typeof value.dir !== 'string' || !value.dir
          || !localDirs.some(dir => relative(dir, value.dir) === ''))) return null;
        return value;
      } catch { return null; }
    };
    const identifies = (value: any) => Array.isArray(value?.extensions) && value.extensions.some((entry: any) => entry?.name === 'cortico-world-self-checkup' || entry?.worldId === 'self-checkup');
    const first = await request(primary, 800);
    if (identifies(first)) {
      // Legacy extension lists can be displayed, but package identity alone
      // cannot authorize reading a companion's prompts on a shared machine.
      this.activeWebPort = first.dir ? primary : null;
      return { port: primary, value: first };
    }
    if (configured !== null && configured !== 17788) {
      this.activeWebPort = first?.dir ? primary : null;
      return { port: primary, value: first };
    }
    const candidates = await Promise.all([17788, 17789, 17790, 17791]
      .filter((port) => port !== primary)
      .map(async (port) => ({ port, value: await request(port, 600) })));
    const hits = candidates.filter(({ value }) => identifies(value));
    // Legacy hosts omit dir. Only follow an unambiguous legacy alternative
    // when the original port also responded using this older format.
    const match = hits.find(({ value }) => value.dir)
      ?? (first && !first.dir && hits.length === 1 ? hits[0] : null);
    if (match) { this.activeWebPort = match.value.dir ? match.port : null; return match; }
    this.activeWebPort = first?.dir ? primary : null;
    return { port: primary, value: first };
  }

  private inventoryStale() {
    return !this.passiveInventoryState || Date.now() - this.inventoryReadAt >= CACHE_TTL_MS;
  }

  private async readHostInventory() {
    let inventory: { status: string; rows: unknown[]; detail: string } | null = null;
    try {
      const { value } = await this.discoverWebPort();
      if (!value) throw Error('inventory-http-failed');
      if (!Array.isArray(value?.extensions)) throw Error('inventory-invalid');
      let worlds: Record<string, { enabled?: boolean }> | undefined;
      try { worlds = readJsonFile(join(this.botDir, 'config.json'))?.worlds; } catch { /* configuration unavailable */ }
      inventory = { status: 'ready', detail: '本机宿主 /api/extensions 实时清单', rows: value.extensions
        .filter((item: any) => item && typeof item.name === 'string')
        .map((item: any) => ({ name: item.name, id: item.worldId || item.name, kind: item.kind, version: item.version,
          loadFailed: item.state === 'failed',
          ...(item.state === 'pending-restart' ? { pendingRestart: true, installedVersion: item.installedVersion } : {}),
          configuredButUnmounted: item.kind === 'world' && item.state === 'loaded' && item.loaded === true
            && item.enabled === false && typeof item.worldId === 'string' && worlds?.[item.worldId]?.enabled === true,
          enabled: item.state === 'failed' ? false : typeof item.enabled === 'boolean' ? item.enabled
            : typeof item.loaded === 'boolean' ? item.loaded : null, label: item.label, description: item.description })) };
    } catch {
      this.activeWebPort = null;
      const extDirs = [join(this.homeDir, 'extensions'), join(dirname(this.homeDir), 'extensions')];
      let manifest: any = null;
      let owners: any = null;
      for (const dir of extDirs) {
        if (!manifest) try { manifest = readJsonFile(join(dir, 'package.json')); } catch {}
        if (!owners) try { owners = readJsonFile(join(dir, 'world-owners.json')); } catch {}
      }
      if (!owners) try { owners = readJsonFile(join(this.homeDir, 'world-owners.json')); } catch {}
      if (manifest || owners) {
        const dependencies = { ...manifest?.dependencies, ...manifest?.optionalDependencies };
        const ownership = owners?.owners ?? owners ?? {};
        const rows = new Map<string, any>();
        for (const [id, owner] of Object.entries(ownership)) {
          const value = owner as any;
          const name = typeof value === 'string' ? value : value?.packageName ?? value?.package ?? value?.name;
          if (typeof name !== 'string' || !name) continue;
          rows.set(id, { id, name, kind: 'world', version: null, enabled: null, label: value?.label, description: value?.description });
        }
        for (const name of Object.keys(dependencies)) {
          if (![...rows.values()].some((row) => row.name === name)) rows.set(name, { id: name, name, kind: null, version: null, enabled: null });
        }
        inventory = { status: 'partial', rows: [...rows.values()], detail: '只读本地安装清单；运行启用状态与实际版本未知' };
      }
    }
    if (!inventory) {
      const result = await this.cooperative.readInventory();
      if (result.ok) inventory = result.inventory;
    }
    this.passiveInventoryState = inventory ?? { status: 'unavailable', rows: [] };
    this.inventoryReadAt = Date.now();
    this.passiveCache = null;
    return inventory ? { ok: true, inventory, error: undefined } : { ok: false, error: 'inventory-unavailable' };
  }

  private passiveReport(force = false) {
    const now = Date.now();
    if (!force && this.passiveCache && now - this.passiveCache.at < CACHE_TTL_MS) return this.passiveCache.report;
    if (force) this.cache = { snapshot: null, at: 0, key: '' };
    const report = collectPassiveDiagnostics({ dataDir: this.dataDir, snapshot: this.safeSnapshot(),
      contextWindow: this.contextWindow(), inventory: this.passiveInventoryState ?? this.cooperative.status().inventory,
      timezone: this.timezone, workspaceDir: this.memoryDir, now, sampleDays: this.sampleDays() });
    this.passiveCache = { at: now, report };
    return report;
  }

  private safeSnapshot(): Snapshot {
    try {
      return this.snapshot();
    } catch (err) {
      const reason = `unreadable: ${err instanceof Error ? err.message : String(err)}`;
      return {
        usage: { ok: false, path: '', reason, records: [], skippedLines: 0 },
        config: { ok: false, path: '', reason, context: null, rounds: null, activeProvider: '' },
        handoffs: { ok: false, path: '', reason, files: [] },
        memory: { ok: false, path: '', reason, problems: [] },
        problems: [reason],
        collectedAt: Date.now(),
        sampleDays: this.sampleDays(),
      } as unknown as Snapshot;
    }
  }
}

/** 装配层用这个定义挂载。 */
export const CHECKUP_WORLD: WorldDefinition<CheckupSection> = {
  id: CHECKUP_ID,
  label: '体检报告',
  defaults: () => structuredClone(CHECKUP_DEFAULTS),
  create: (ctx: WorldContext<CheckupSection>) => new CheckupWorld({
    cfg: ctx.cfg,
    botDir: ctx.botDir,
    dataDir: ctx.dataDir,
    homeDir: (ctx as WorldContext<CheckupSection> & { homeDir?: string }).homeDir,
    botName: ctx.botName,
    timezone: ctx.timezone,
    packageDir: ctx.packageDir,
    // 保留旧版默认目录，采集时优先使用部署的实际路径。
    memoryDir: join(ctx.botDir, 'workspace'),
  }),
};

/** Assembly opt-in: the host supplies a bridge explicitly; the default stays passive. */
export function createCooperativeCheckupDefinition(
  hostFactory: (ctx: WorldContext<CheckupSection>) => CooperativeHost,
): WorldDefinition<CheckupSection> {
  return {
    ...CHECKUP_WORLD,
    create: (ctx) => new CheckupWorld({
      cfg: ctx.cfg, botDir: ctx.botDir, dataDir: ctx.dataDir, botName: ctx.botName,
      timezone: ctx.timezone, packageDir: ctx.packageDir,
      homeDir: (ctx as WorldContext<CheckupSection> & { homeDir?: string }).homeDir,
      memoryDir: join(ctx.botDir, 'workspace'), cooperativeHost: hostFactory(ctx),
    }),
  };
}

export default CHECKUP_WORLD;

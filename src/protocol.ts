// Контракт панель <-> worker.
export {}

export type QuotaMode = 'auto' | 'turbo' | 'balance' | 'eco'
export type ConfigMode = Exclude<QuotaMode, 'auto'>
export type ModeEffort = 'low' | 'medium' | 'high' | 'xhigh'
export type Lang = 'en' | 'ru' | 'zh'
export type AnalyticsRange = '30m' | '1h' | '6h' | '24h' | '48h' | '7d' | '30d'
export type AnalyticsGranularity = 'minute' | 'hour' | 'day'
export type AnalyticsSource = 'analytics-api' | 'activity-fallback'
export type StatusBarDisplayMode = 'auto' | 'rpd' | 'percent' | 'bars' | 'spend' | 'balance' | 'combined'
export type StatusBarClickAction = 'open' | 'refresh'

export interface StatusBarConfig {
  visible: boolean
  mode: StatusBarDisplayMode
  showPace: boolean
  showPrefix: boolean
  clickAction: StatusBarClickAction
}

/** Per-mode конфиг-метаданные. Плагин их ХРАНИТ и показывает, но НЕ применяет к агенту —
 * реальные effort/модели/воркеры задаёт агент Orca при запуске.
 * Скилл/агент могут читать эти значения как подсказку. */
export interface ModeConfig {
  effort: ModeEffort
  workers: number // 1..4, макс. параллельных воркеров
  subagents: boolean
}

export type ModeConfigs = Record<ConfigMode, ModeConfig>

export interface KeyUsageStats {
  daily: number | null
  weekly: number | null
  monthly: number | null
  total: number | null
  limit: number | null
  limitRemaining: number | null
}

export interface LiveRateStats {
  rpm: number | null // current requests/min over recent rolling window (0 when idle, null until >= 2 samples)
  rps: number | null // rpm !== null ? rpm / 60 : null
  rpmPeak: number | null // peak observed RPM today
  rpmCap: number // from skill config rpmCap (default 20) or /api/v1/key rate limit if provided
  rph: number | null // current requests/hour burn rate
  safeRph: number // sustainable budget until 00:00 UTC reset (remaining / hoursUntilReset)
  etaEmptySec: number | null // projected seconds until quota hits 0 at current burn rate (null if idle or lasts past reset)
  samplesCount: number // number of recorded samples today
}

export interface LiveSpendStats {
  usdPerHour: number | null // live USD burn rate over recent rolling window (null until >= 2 samples or 0 when idle)
  weekAvgPerDay: number // estimated average USD/day from usage_weekly over elapsed days of the current UTC week (Monday=1..Sunday=7)
  keyLimitPctRemaining: number | null // percentage of key USD limit remaining (limitRemaining / limit * 100, or null if no limit)
  keyLimitRunwayDays: number | null // projected days until key limitRemaining hits 0 based on max(usage_daily, weekAvgPerDay) (or null if idle/no limit)
}

export interface AnalyticsTopModel {
  model: string
  provider: string
  requests: number
  requestSharePct: number
  tokens: number
  tokenSharePct: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  reasoningTokens: number
  spend: number
  spendSharePct: number
}

export interface AnalyticsTopProvider {
  provider: string
  requests: number
  requestSharePct: number
  tokens: number
  tokenSharePct: number
  spend: number
  spendSharePct: number
}

export interface AnalyticsDailyPoint {
  date: string
  requests: number
  tokens: number
  spend: number
}

export interface AnalyticsPeakDay {
  date: string
  requests: number
  tokens: number
  spend: number
}

export interface AnalyticsData {
  range: AnalyticsRange
  granularity: AnalyticsGranularity
  source: AnalyticsSource
  balance: number | null
  totalCredits: number | null
  totalUsage: number | null
  spend30d: number
  totalRequests: number
  activeDays: number
  avgRequestsPerActiveDay: number
  avgSpendPerActiveDay: number
  avgCostPerReq: number
  avgCostPer1MTokens: number
  runwayDays: number | null
  todayRequests: number
  peakDay: AnalyticsPeakDay | null
  totalTokens: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  reasoningTokens: number
  cacheHitPct: number
  topModels: AnalyticsTopModel[]
  topProviders: AnalyticsTopProvider[]
  dailySeries: AnalyticsDailyPoint[]
  fetchedAt: number
}

export interface SkillTargetStatus {
  name: string
  path: string
  kind: 'bot' | 'opencode'
  installed: boolean
}

export interface SkillStatus {
  ok: boolean
  path: string | null
  botsTotal: number
  botsInstalled: number
  opencodeInstalled: boolean
  targets: SkillTargetStatus[]
}

declare module 'orca' {
  interface PluginPanelEvents {
    'quota.updated': PluginRequests['quota.get']['output']
  }

  interface PluginRequests {
    /** Свежий статус лимита OpenRouter (rpd + credits + режим + пороги). */
    'quota.get': {
      output: {
        ok: boolean
        stale?: boolean
        error?: string
        used: number
        limit: number
        remaining: number
        creditsRemaining: number | null
        isFreeTier: boolean
        resetAt: number | null // epoch ms (00:00 UTC)
        updatedAt: number // epoch ms
        manualMode: QuotaMode
        effectiveMode: Exclude<QuotaMode, 'auto'>
        turboAbove: number
        ecoBelow: number
        hasKey: boolean
        keyFromTxt: boolean
        hasMgmtKey: boolean
        keyUsage: KeyUsageStats
        liveRate: LiveRateStats
        liveSpend: LiveSpendStats
        modeConfigs: ModeConfigs
        statusBarConfig: StatusBarConfig
        cachedBalance?: number | null
        lang: Lang | null // сохранённый язык вручную, иначе null (автоопределение)
        version?: string
      }
    }
    /** Задать ручной режим (auto/turbo/balance/eco). */
    'quota.setMode': {
      input: { mode: QuotaMode }
      output: { ok: boolean; manualMode: QuotaMode }
    }
    /** Задать пороги режимов. */
    'quota.setThresholds': {
      input: { turboAbove: number; ecoBelow: number }
      output: { ok: boolean; turboAbove: number; ecoBelow: number }
    }
    /** Сохранить per-mode конфиг-метаданные (хранятся, не применяются к агенту). */
    'quota.setModeConfig': {
      input: { mode: ConfigMode; config: ModeConfig }
      output: { ok: boolean; mode: ConfigMode; config: ModeConfig }
    }
    /** Настроить виджет в статус-баре. */
    'quota.setStatusBarConfig': {
      input: { config: Partial<StatusBarConfig> }
      output: { ok: boolean; config: StatusBarConfig }
    }
    /** Задать/очистить API-ключ (пустой = очистить). pin — задать PIN для просмотра. */
    'quota.setKey': {
      input: { key: string; pin?: string }
      output: { ok: boolean; hasKey: boolean }
    }
    /** Есть ли заданный PIN для просмотра ключа. */
    'quota.hasPin': {
      output: { ok: boolean; hasPin: boolean }
    }
    /** Задать/очистить PIN (только хеш, ключ не трогается). */
    'quota.setPin': {
      input: { pin: string }
      output: { ok: boolean; error?: string }
    }
    /** Показать ключ по PIN. */
    'quota.revealKey': {
      input: { pin: string }
      output: { ok: boolean; key?: string; error?: string }
    }
    /** Показать Management-ключ по PIN. */
    'quota.revealManagementKey': {
      input: { pin: string }
      output: { ok: boolean; key?: string; error?: string }
    }
    /** Очистить логи. */
    'quota.clearLogs': {
      output: { ok: boolean }
    }
    /** Сохранить язык интерфейса вручную (en/ru/zh). */
    'quota.setLang': {
      input: { lang: Lang }
      output: { ok: boolean; lang: Lang }
    }
    /** Установить скилл из бандла (сохраняя user config/key/mode). */
    'quota.installSkill': {
      output: { ok: boolean; path?: string; count?: number; error?: string }
    }
    /** Удалить установленный скилл + автоматизацию. */
    'quota.uninstallSkill': {
      output: { ok: boolean; error?: string }
    }
    /** Путь установленного скилла (или null) + статус целей. */
    'quota.getInstalled': {
      output: SkillStatus
    }
    /** Статус установки скилла по целям (боты Orca + OpenCode). */
    'quota.getSkillStatus': {
      output: SkillStatus
    }
    /** Сохранить/очистить Management API ключ для 30-дневной аналитики. */
    'quota.setManagementKey': {
      input: { key: string }
      output: { ok: boolean; hasMgmtKey: boolean; error?: string }
    }
    /** Очистить Management API ключ. */
    'quota.clearManagementKey': {
      output: { ok: boolean; hasMgmtKey: boolean }
    }
    /** Получить аналитику за выбранный период (30m..30d) с кэшем и 429 backoff. */
    'quota.getAnalytics': {
      input: { force?: boolean; range?: AnalyticsRange }
      output: {
        ok: boolean
        status: 'ok' | 'no-key' | 'unauthorized' | 'forbidden' | 'rate-limited' | 'error'
        hasMgmtKey: boolean
        cached?: boolean
        retryAfterSec?: number
        error?: string
        data?: AnalyticsData | null
      }
    }
    /** Последние логи плагина (ring buffer). */
    'quota.getLogs': {
      output: { ok: boolean; lines: { ts: number; level: string; line: string }[] }
    }
    /** Прочитать config.json скилла. */
    'quota.getSkillConfig': {
      output: { ok: boolean; config?: string; error?: string }
    }
    /** Записать config.json + синхронизировать Orca-автоматизацию из cronMinutes. */
    'quota.setSkillConfig': {
      input: { config: string }
      output: { ok: boolean; automationId?: string | null; automationError?: string | null; error?: string }
    }
  }
}
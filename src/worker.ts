// Worker: опрос /api/v1/key OpenRouter. Ключ и пороги хранит сам (storage:own),
// с фолбэком на env и key.txt скилла. Делает плагин самодостаточным.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AnalyticsDailyPoint,
  AnalyticsData,
  AnalyticsGranularity,
  AnalyticsPeakDay,
  AnalyticsRange,
  AnalyticsSource,
  AnalyticsTopModel,
  AnalyticsTopProvider,
  KeyUsageStats,
  LiveRateStats,
  LiveSpendStats,
  PluginRequests,
  SkillStatus,
  SkillTargetStatus,
  StatusBarClickAction,
  StatusBarConfig,
  StatusBarDisplayMode
} from './protocol'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const SKILL_DIR = join(homedir(), '.orca', 'bots', 'bot', 'skills', 'quota-aware-planning')
const KEY_FILE = join(SKILL_DIR, 'key.txt')
const MODE_FILE = join(SKILL_DIR, 'mode.txt')
const OC_SKILL_DIR = join(homedir(), '.config', 'opencode', 'skills', 'quota-aware-planning')
const BOT_NAME = 'Славик'

// Plugin version (from orca-plugin.json), shown in the panel header badge.
let PLUGIN_VERSION = '1.0.0'
try {
  const here = dirname(fileURLToPath(import.meta.url))
  const man = JSON.parse(readFileSync(join(here, '..', 'orca-plugin.json'), 'utf-8'))
  if (man && typeof man.version === 'string') PLUGIN_VERSION = man.version
} catch { /* keep default */ }

// Resolve the orca CLI (on PATH, or the standard install location).
function orcaBin(): string {
  const candidates = [
    join(homedir(), 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
    join(homedir(), 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca')
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return process.platform === 'win32' ? 'orca.exe' : 'orca'
}

export function installedPluginKey(metaUrl = import.meta.url): string {
  const dirs = metaUrl.split('/').slice(0, -1)
  const seg = dirs.find((s) => /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/.test(s))
  return seg || 'local.quota-panel'
}

function openQuotaPanel(orca: OrcaWorkerApi): void {
  if (process.env.NODE_TEST_CONTEXT) return
  try {
    const bin = process.env.ORCA_CLI_COMMAND || orcaBin()
    const useShell = process.platform === 'win32' && !existsSync(bin)
    const child = spawn(bin, ['plugin', 'open', installedPluginKey(), '--panel', 'quota-panel'], {
      shell: useShell,
      windowsHide: true,
      stdio: 'ignore',
      detached: true,
      env: process.env
    })
    child.on('error', (e) => {
      try { orca.log('openQuotaPanel spawn error: ' + String(e)) } catch { /* ignore */ }
    })
    child.unref()
  } catch (e) {
    try { orca.log('openQuotaPanel failed: ' + String(e)) } catch { /* ignore */ }
  }
}

// Create/update/remove the real Orca bot-automation from cronMinutes. Best-effort.
let automationIdCache: string | null = null

// Run the orca CLI asynchronously (non-blocking) and resolve with stdout.
function runOrca(args: string[]): Promise<{ ok: boolean; out?: string; error?: string }> {
  return new Promise((resolve) => {
    let bin = orcaBin()
    // On Windows, if the resolved name has no extension and isn't an absolute
    // path that exists, fall back to PATH lookup via the shell.
    const useShell = process.platform === 'win32' && !existsSync(bin)
    const child = spawn(bin, args, { shell: useShell, windowsHide: true, env: process.env })
    let out = ''
    let err = ''
    child.stdout?.on('data', (d) => { out += d.toString() })
    child.stderr?.on('data', (d) => { err += d.toString() })
    child.on('error', (e) => resolve({ ok: false, error: 'spawn: ' + String(e) }))
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true, out })
      else resolve({ ok: false, error: `exit ${code}: ${err.slice(0, 300) || out.slice(0, 300)}` })
    })
  })
}

function syncAutomation(mins: number): Promise<{ ok: boolean; id?: string; error?: string }> {
  const schedule = '*/' + Math.max(1, mins) + ' * * * *'
  const prompt = 'Quota loop. Read ~/.orca/bots/bot/skills/quota-aware-planning/config.json for tunables (cronMinutes, maxWorkers, perWorkerRpm, rpmCap, defaultEffort, workWindowHours). Run: bash ~/.orca/bots/bot/skills/quota-aware-planning/scripts/check.sh . If a work window is active (workWindowHours set or client asked for H hours): target_burn=remaining/H; maxConcurrent=min(maxWorkers, floor(rpmCap/perWorkerRpm)); adjust parallel workers — add if behind plan (up to maxConcurrent), ease if remaining<150 or near 0. Respect rpmCap (~20 RPM free tier) — never exceed; on HTTP 429 back off. If idle, print one short line with remaining and stop. Do not push anything to repos.'
  return (async () => {
    if (automationIdCache) {
      const r = await runOrca(['automations', 'edit', automationIdCache, '--trigger', schedule, '--json'])
      return r.ok ? { ok: true, id: automationIdCache } : { ok: false, error: r.error }
    }
    const r = await runOrca(['automations', 'create', '--name', 'Quota review', '--trigger', schedule, '--bot', BOT_NAME, '--prompt', prompt, '--json'])
    if (!r.ok) return { ok: false, error: r.error }
    try {
      const j = JSON.parse(r.out || '{}')
      const id = j && j.result && j.result.automation && j.result.automation.id
      if (id) automationIdCache = id
      return id ? { ok: true, id } : { ok: false, error: 'no id in create output' }
    } catch (e) {
      return { ok: false, error: 'parse: ' + String(e) }
    }
  })()
}

function removeAutomation(orca: OrcaWorkerApi): void {
  if (!automationIdCache) return
  const id = automationIdCache
  automationIdCache = null
  orca.storage.delete('automationId').catch(() => { /* ignore */ })
  runOrca(['automations', 'remove', id, '--json']).catch(() => { /* ignore */ })
}

type Mode = 'auto' | 'turbo' | 'balance' | 'eco'
type ConfigMode = Exclude<Mode, 'auto'>
type ModeEffort = 'low' | 'medium' | 'high' | 'xhigh'
type Lang = 'en' | 'ru' | 'zh'
interface ModeConfig { effort: ModeEffort; workers: number; subagents: boolean }
type ModeConfigs = Record<ConfigMode, ModeConfig>

async function loadLang(orca: OrcaWorkerApi): Promise<Lang | null> {
  try {
    const v = await orca.storage.get('lang')
    if (v === 'en' || v === 'ru' || v === 'zh') return v
  } catch {
    /* ignore */
  }
  return null
}

const DEFAULT_MODE_CONFIGS: ModeConfigs = {
  turbo: { effort: 'high', workers: 4, subagents: true },
  balance: { effort: 'medium', workers: 2, subagents: true },
  eco: { effort: 'low', workers: 1, subagents: false }
}

function sanitizeConfig(m: ConfigMode, raw: unknown): ModeConfig {
  const d = DEFAULT_MODE_CONFIGS[m]
  if (!raw || typeof raw !== 'object') return { ...d }
  const o = raw as Partial<ModeConfig>
  const effort: ModeEffort =
    o.effort === 'low' || o.effort === 'medium' || o.effort === 'high' || o.effort === 'xhigh' ? o.effort : d.effort
  const workers = typeof o.workers === 'number' && isFinite(o.workers) ? Math.min(4, Math.max(1, Math.round(o.workers))) : d.workers
  const subagents = typeof o.subagents === 'boolean' ? o.subagents : d.subagents
  return { effort, workers, subagents }
}

export const DEFAULT_STATUS_BAR_CONFIG: StatusBarConfig = {
  visible: true,
  mode: 'auto',
  showPace: true,
  showPrefix: true,
  clickAction: 'open'
}

const VALID_SB_MODES: ReadonlySet<StatusBarDisplayMode> = new Set([
  'auto', 'rpd', 'percent', 'bars', 'spend', 'balance', 'combined'
])

export function sanitizeStatusBarConfig(raw: unknown): StatusBarConfig {
  const d = DEFAULT_STATUS_BAR_CONFIG
  if (!raw || typeof raw !== 'object') return { ...d }
  const o = raw as Partial<StatusBarConfig>
  const visible = typeof o.visible === 'boolean' ? o.visible : d.visible
  const mode: StatusBarDisplayMode = typeof o.mode === 'string' && VALID_SB_MODES.has(o.mode as StatusBarDisplayMode)
    ? (o.mode as StatusBarDisplayMode)
    : d.mode
  const showPace = typeof o.showPace === 'boolean' ? o.showPace : d.showPace
  const showPrefix = typeof o.showPrefix === 'boolean' ? o.showPrefix : d.showPrefix
  const clickAction: StatusBarClickAction = o.clickAction === 'open' || o.clickAction === 'refresh'
    ? o.clickAction
    : d.clickAction
  return { visible, mode, showPace, showPrefix, clickAction }
}

async function loadStatusBarConfig(orca: OrcaWorkerApi): Promise<StatusBarConfig> {
  try {
    const v = await orca.storage.get('statusBarConfig')
    if (v && typeof v === 'object') return sanitizeStatusBarConfig(v)
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_STATUS_BAR_CONFIG }
}

async function loadModeConfigs(orca: OrcaWorkerApi): Promise<ModeConfigs> {
  let stored: Record<string, unknown> = {}
  try {
    const t = await orca.storage.get('modeConfigs')
    if (t && typeof t === 'object') stored = t as Record<string, unknown>
  } catch {
    /* ignore */
  }
  return {
    turbo: sanitizeConfig('turbo', stored.turbo),
    balance: sanitizeConfig('balance', stored.balance),
    eco: sanitizeConfig('eco', stored.eco)
  }
}

// --- Encrypted key storage (AES-256-GCM, machine-local derived key) ---
// The key is encrypted at rest inside plugin storage. The derivation uses a
// machine-local secret (hostname + user + a fixed salt) so the blob is useless
// if copied to another machine. This is obfuscation-grade, not a hardware vault.
function machineSecret(): Buffer {
  const raw = [process.env.COMPUTERNAME || '', process.env.USERNAME || '', homedir(), 'orca-quota-panel/v1'].join('|')
  return createHash('sha256').update(raw).digest() // 32 bytes
}
function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}
function encryptKey(plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', machineSecret(), iv)
  const enc = Buffer.concat([c.update(plain, 'utf-8'), c.final()])
  const tag = c.getAuthTag()
  return [iv.toString('hex'), tag.toString('hex'), enc.toString('hex')].join('.')
}
function decryptKey(blob: string): string | null {
  try {
    const [ivh, tagh, datah] = blob.split('.')
    if (!ivh || !tagh || !datah) return null
    const d = createDecipheriv('aes-256-gcm', machineSecret(), Buffer.from(ivh, 'hex'))
    d.setAuthTag(Buffer.from(tagh, 'hex'))
    const dec = Buffer.concat([d.update(Buffer.from(datah, 'hex')), d.final()])
    return dec.toString('utf-8')
  } catch {
    return null
  }
}

// --- Cross-install encrypted vault (~/.orca/quota-panel/vault.enc) ---
interface VaultPayload {
  orKeyEnc?: string
  orMgmtKeyEnc?: string
  pinHash?: string
}

function getVaultPath(): string {
  const override = process.env.QUOTA_PANEL_VAULT_PATH
  if (override && override.trim()) return override.trim()
  return join(homedir(), '.orca', 'quota-panel', 'vault.enc')
}

function readVault(): VaultPayload {
  try {
    const vp = getVaultPath()
    if (!existsSync(vp)) return {}
    const blob = readFileSync(vp, 'utf-8').trim()
    if (!blob) return {}
    const dec = decryptKey(blob)
    if (!dec) return {}
    const parsed = JSON.parse(dec)
    if (parsed && typeof parsed === 'object') return parsed as VaultPayload
  } catch { /* ignore */ }
  return {}
}

function writeVault(payload: VaultPayload): void {
  try {
    const vp = getVaultPath()
    const clean: VaultPayload = {}
    if (payload.orKeyEnc) clean.orKeyEnc = payload.orKeyEnc
    if (payload.orMgmtKeyEnc) clean.orMgmtKeyEnc = payload.orMgmtKeyEnc
    if (payload.pinHash) clean.pinHash = payload.pinHash
    if (!clean.orKeyEnc && !clean.orMgmtKeyEnc && !clean.pinHash) {
      rmSync(vp, { force: true })
      return
    }
    mkdirSync(dirname(vp), { recursive: true })
    const encrypted = encryptKey(JSON.stringify(clean))
    writeFileSync(vp, encrypted, { encoding: 'utf-8', mode: 0o600 })
    if (process.platform !== 'win32') {
      try { chmodSync(vp, 0o600) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function updateVault(patch: { orKeyEnc?: string | null; orMgmtKeyEnc?: string | null; pinHash?: string | null }): void {
  const cur = readVault()
  if (patch.orKeyEnc === null) delete cur.orKeyEnc
  else if (typeof patch.orKeyEnc === 'string' && patch.orKeyEnc) cur.orKeyEnc = patch.orKeyEnc
  if (patch.orMgmtKeyEnc === null) delete cur.orMgmtKeyEnc
  else if (typeof patch.orMgmtKeyEnc === 'string' && patch.orMgmtKeyEnc) cur.orMgmtKeyEnc = patch.orMgmtKeyEnc
  if (patch.pinHash === null) delete cur.pinHash
  else if (typeof patch.pinHash === 'string' && patch.pinHash) cur.pinHash = patch.pinHash
  writeVault(cur)
}

function getKeyFilePath(): string | null {
  const override = process.env.QUOTA_PANEL_KEY_FILE
  if (override !== undefined) {
    const trimmed = override.trim()
    if (!trimmed || trimmed.toLowerCase() === 'none') return null
    return trimmed
  }
  if (process.env.NODE_TEST_CONTEXT || process.env.QUOTA_PANEL_VAULT_PATH) {
    return null
  }
  return KEY_FILE
}

// Write the plaintext key to key.txt so the bash skill (check.sh) can read it.
function writeKeyTxt(key: string): void {
  const kf = getKeyFilePath()
  if (!kf) return
  try { mkdirSync(dirname(kf), { recursive: true }); writeFileSync(kf, key, 'utf-8') } catch { /* ignore */ }
}

async function loadKey(orca: OrcaWorkerApi): Promise<{ key: string | null; fromTxt: boolean }> {
  const env = process.env.OPENROUTER_API_KEY
  if (env && env.trim()) return { key: env.trim(), fromTxt: false }
  // Primary: encrypted blob inside plugin storage.
  try {
    const enc = await orca.storage.get('orKeyEnc')
    if (typeof enc === 'string' && enc) {
      const dec = decryptKey(enc)
      if (dec) return { key: dec, fromTxt: false }
    }
  } catch {
    /* ignore */
  }
  // Cross-install encrypted vault fallback (re-hydrates orca.storage).
  const vault = readVault()
  if (vault.orKeyEnc) {
    const dec = decryptKey(vault.orKeyEnc)
    if (dec) {
      try { await orca.storage.set('orKeyEnc', vault.orKeyEnc) } catch { /* ignore */ }
      if (vault.pinHash) {
        try {
          const existingPin = await orca.storage.get('pinHash')
          if (!existingPin) await orca.storage.set('pinHash', vault.pinHash)
        } catch { /* ignore */ }
      }
      return { key: dec, fromTxt: false }
    }
  }
  // Legacy plaintext (migration).
  try {
    const stored = await orca.storage.get('orKey')
    if (typeof stored === 'string' && stored.trim()) return { key: stored.trim(), fromTxt: false }
  } catch {
    /* ignore */
  }
  const kf = getKeyFilePath()
  if (kf) {
    try {
      const k = readFileSync(kf, 'utf-8').trim()
      if (k) return { key: k, fromTxt: true }
    } catch {
      /* ignore */
    }
  }
  return { key: null, fromTxt: false }
}

async function loadMgmtKey(orca: OrcaWorkerApi): Promise<string | null> {
  const env = process.env.OPENROUTER_MANAGEMENT_KEY
  if (env && env.trim()) return env.trim()
  try {
    const enc = await orca.storage.get('orMgmtKeyEnc')
    if (typeof enc === 'string' && enc) {
      const dec = decryptKey(enc)
      if (dec) return dec
    }
  } catch { /* ignore */ }
  const vault = readVault()
  if (vault.orMgmtKeyEnc) {
    const dec = decryptKey(vault.orMgmtKeyEnc)
    if (dec) {
      try { await orca.storage.set('orMgmtKeyEnc', vault.orMgmtKeyEnc) } catch { /* ignore */ }
      if (vault.pinHash) {
        try {
          const existingPin = await orca.storage.get('pinHash')
          if (!existingPin) await orca.storage.set('pinHash', vault.pinHash)
        } catch { /* ignore */ }
      }
      return dec
    }
  }
  return null
}

async function loadPinHash(orca: OrcaWorkerApi): Promise<string | null> {
  try {
    const h = await orca.storage.get('pinHash')
    if (typeof h === 'string' && h) return h
  } catch { /* ignore */ }
  const vault = readVault()
  if (vault.pinHash) {
    try { await orca.storage.set('pinHash', vault.pinHash) } catch { /* ignore */ }
    return vault.pinHash
  }
  return null
}

async function revealEncryptedKey(
  orca: OrcaWorkerApi,
  pin: string,
  storageKey: 'orKeyEnc' | 'orMgmtKeyEnc',
  vaultField: 'orKeyEnc' | 'orMgmtKeyEnc'
): Promise<{ ok: boolean; key?: string; error?: string }> {
  try {
    const h = await loadPinHash(orca)
    if (!h) return { ok: false, error: 'no-pin' }
    if (sha256(String(pin || '').trim()) !== h) return { ok: false, error: 'bad-pin' }
    let enc: string | null = null
    try {
      const s = await orca.storage.get(storageKey)
      if (typeof s === 'string' && s) enc = s
    } catch { /* ignore */ }
    if (!enc) {
      const vault = readVault()
      if (vault[vaultField]) {
        enc = vault[vaultField]!
        try { await orca.storage.set(storageKey, enc) } catch { /* ignore */ }
      }
    }
    if (!enc) return { ok: false, error: 'no-key' }
    const dec = decryptKey(enc)
    return dec ? { ok: true, key: dec } : { ok: false, error: 'decrypt-failed' }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

const MGMT_GET_ALLOWLIST = new Set([
  'https://openrouter.ai/api/v1/credits',
  'https://openrouter.ai/api/v1/activity',
  'https://openrouter.ai/api/v1/analytics/meta'
])
const MGMT_POST_QUERY_URL = 'https://openrouter.ai/api/v1/analytics/query'

export interface MgmtRequestOptions {
  method?: string
  body?: unknown
  fetchImpl?: typeof fetch
}

/**
 * Strict read-only request wrapper for OpenRouter Management API keys.
 * Allows ONLY:
 *   - GET https://openrouter.ai/api/v1/credits
 *   - GET https://openrouter.ai/api/v1/activity
 *   - GET https://openrouter.ai/api/v1/analytics/meta
 *   - POST https://openrouter.ai/api/v1/analytics/query
 * Rejects any other URL or HTTP method before calling fetch.
 */
/**
 * Format thrown fetch/network errors (e.g. Node undici `TypeError: fetch failed`)
 * into concise human-readable text with root cause code when available.
 */
export function formatNetworkError(e: unknown): string {
  const cause = (e as any)?.cause
  const code = cause?.code || cause?.errno || cause?.name
  const msg = cause?.message || (e instanceof Error ? e.message : String(e))
  return code ? `Network error (${code})` : `Network error: ${msg}`
}

/**
 * Fetch wrapper that forces `Connection: close` (avoiding stale pooled keep-alive
 * sockets across 60s polls), attaches an AbortSignal timeout, and retries once on
 * thrown network/timeout errors (never retrying returned HTTP responses).
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  retries = 1,
  timeoutMs = 15_000,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  let headers: HeadersInit
  if (init.headers instanceof Headers) {
    const h = new Headers(init.headers)
    h.set('Connection', 'close')
    headers = h
  } else if (Array.isArray(init.headers)) {
    headers = [...init.headers.filter(([k]) => k.toLowerCase() !== 'connection'), ['Connection', 'close']]
  } else {
    headers = { ...(init.headers as Record<string, string> | undefined), Connection: 'close' }
  }

  let lastErr: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const signal = init.signal ?? (
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined
      )
      return await fetchImpl(url, { ...init, headers, ...(signal ? { signal } : {}) })
    } catch (e) {
      lastErr = e
      if (attempt < retries) {
        const delayMs = process.env.NODE_TEST_CONTEXT ? 0 : 250
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
      }
    }
  }
  throw lastErr
}

export async function mgmtReadOnlyRequest(
  url: string,
  mgmtKey: string,
  options: MgmtRequestOptions = {}
): Promise<Response> {
  const method = String(options.method || 'GET').toUpperCase()
  const fetchImpl = options.fetchImpl || fetch
  if (method === 'GET') {
    if (!MGMT_GET_ALLOWLIST.has(url)) {
      throw new Error(`mgmtReadOnlyRequest blocked non-allowlisted GET URL: ${url}`)
    }
    return fetchWithRetry(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${mgmtKey}` }
    }, 1, 15_000, fetchImpl)
  }
  if (method === 'POST') {
    if (url !== MGMT_POST_QUERY_URL) {
      throw new Error(`mgmtReadOnlyRequest blocked non-allowlisted POST URL: ${url}`)
    }
    return fetchWithRetry(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mgmtKey}`,
        'Content-Type': 'application/json'
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : '{}'
    }, 1, 15_000, fetchImpl)
  }
  throw new Error(`mgmtReadOnlyRequest blocked disallowed HTTP method ${method} for ${url}`)
}

/**
 * Backward-compatible GET-only wrapper for OpenRouter Management API keys.
 */
export async function mgmtGetOnly(
  url: string,
  mgmtKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  return mgmtReadOnlyRequest(url, mgmtKey, { method: 'GET', fetchImpl })
}

export interface RangeSpec {
  ms: number
  granularity: AnalyticsGranularity
  ttlMs: number
  fallbackDays: number
}

const RANGE_SPECS: Record<AnalyticsRange, RangeSpec> = {
  '30m': { ms: 30 * 60_000, granularity: 'minute', ttlMs: 2 * 60_000, fallbackDays: 1 },
  '1h': { ms: 60 * 60_000, granularity: 'minute', ttlMs: 2 * 60_000, fallbackDays: 1 },
  '6h': { ms: 6 * 3600_000, granularity: 'hour', ttlMs: 2 * 60_000, fallbackDays: 1 },
  '24h': { ms: 24 * 3600_000, granularity: 'hour', ttlMs: 5 * 60_000, fallbackDays: 1 },
  '48h': { ms: 48 * 3600_000, granularity: 'hour', ttlMs: 5 * 60_000, fallbackDays: 2 },
  '7d': { ms: 7 * 86400_000, granularity: 'day', ttlMs: 5 * 60_000, fallbackDays: 7 },
  '30d': { ms: 30 * 86400_000, granularity: 'day', ttlMs: 5 * 60_000, fallbackDays: 30 }
}

function normalizeRange(r?: string): AnalyticsRange {
  if (r === '30m' || r === '1h' || r === '6h' || r === '24h' || r === '48h' || r === '7d' || r === '30d') {
    return r
  }
  return '30d'
}

interface AnalyticsMetaInfo {
  metrics: string[]
  dimensions: string[]
  timeDimension: string | null
  fetchedAt: number
}

const ANALYTICS_CACHE_VERSION = 2
let analyticsCacheByRange: Partial<Record<AnalyticsRange, { v: number; data: AnalyticsData; fetchedAt: number }>> = {}
let analyticsMetaCache: AnalyticsMetaInfo | null = null
let latestCachedBalance: number | null = null
let analyticsBackoffUntil = 0
let analyticsBackoffCount = 0

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function numOrZero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function parseRetryAfterMs(header: string | null, attempt: number): number {
  if (header) {
    const secs = Number(header)
    if (Number.isFinite(secs) && secs > 0) return Math.min(300_000, Math.round(secs * 1000))
    const ts = Date.parse(header)
    if (Number.isFinite(ts) && ts > Date.now()) return Math.min(300_000, ts - Date.now())
  }
  return Math.min(300_000, 30_000 * Math.pow(2, Math.min(attempt, 4)))
}

export function aggregateAnalytics(
  creditsJson: any,
  activityJson: any,
  now: number,
  range: AnalyticsRange = '30d',
  source: AnalyticsSource = 'activity-fallback'
): AnalyticsData {
  const spec = RANGE_SPECS[range]
  const cd = (creditsJson && creditsJson.data) || {}
  const totalCredits = numOrNull(cd.total_credits)
  const totalUsage = numOrNull(cd.total_usage)
  const balance = totalCredits !== null && totalUsage !== null ? totalCredits - totalUsage : null

  const rawRows: any[] = Array.isArray(activityJson && activityJson.data) ? activityJson.data : []
  let rows = rawRows
  if (range !== '30d' && rawRows.length > 0) {
    // Filter to trailing UTC day window (fallbackDays) relative to today or latest available date.
    const todayUtc = new Date(now).toISOString().slice(0, 10)
    const dates = rawRows
      .map((r) => (r && typeof r.date === 'string' ? r.date.slice(0, 10) : ''))
      .filter(Boolean)
      .sort()
    const anchorStr = dates.length && dates[dates.length - 1] < todayUtc ? dates[dates.length - 1] : todayUtc
    const anchorMs = Date.parse(anchorStr + 'T00:00:00Z')
    const cutoffStr = Number.isFinite(anchorMs)
      ? new Date(anchorMs - (spec.fallbackDays - 1) * 86400_000).toISOString().slice(0, 10)
      : anchorStr
    rows = rawRows.filter((r) => {
      const d = r && typeof r.date === 'string' ? r.date.slice(0, 10) : ''
      return !d || d >= cutoffStr
    })
  }
  let spend30d = 0
  let totalRequests = 0
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let reasoningTokens = 0

  interface ModelAcc extends AnalyticsTopModel {
    providerReqs: Map<string, number>
  }
  const byModel = new Map<string, ModelAcc>()
  const byProvider = new Map<string, { provider: string; requests: number; tokens: number; spend: number }>()
  const byDate = new Map<string, AnalyticsDailyPoint>()

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue
    const spend = numOrZero(r.usage)
    const reqs = numOrZero(r.requests)
    const pTok = numOrZero(r.prompt_tokens)
    const cTok = numOrZero(r.completion_tokens)
    const cchTok = numOrZero(r.cached_tokens)
    const rsnTok = numOrZero(r.reasoning_tokens)
    const tokens = pTok + cTok

    spend30d += spend
    totalRequests += reqs
    promptTokens += pTok
    completionTokens += cTok
    cachedTokens += cchTok
    reasoningTokens += rsnTok

    const slug = String(r.model || r.model_permaslug || 'unknown')
    const rawProv = typeof r.provider_name === 'string' ? r.provider_name.trim() : ''
    let prevM = byModel.get(slug)
    if (!prevM) {
      prevM = {
        model: slug,
        provider: rawProv,
        requests: 0,
        requestSharePct: 0,
        tokens: 0,
        tokenSharePct: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        spend: 0,
        spendSharePct: 0,
        providerReqs: new Map()
      }
      byModel.set(slug, prevM)
    }
    prevM.spend += spend
    prevM.requests += reqs
    prevM.tokens += tokens
    prevM.promptTokens += pTok
    prevM.completionTokens += cTok
    prevM.cachedTokens += cchTok
    prevM.reasoningTokens += rsnTok
    if (rawProv) {
      prevM.providerReqs.set(rawProv, (prevM.providerReqs.get(rawProv) || 0) + reqs)
    }

    if (rawProv) {
      const prevP = byProvider.get(rawProv) || { provider: rawProv, requests: 0, tokens: 0, spend: 0 }
      prevP.requests += reqs
      prevP.tokens += tokens
      prevP.spend += spend
      byProvider.set(rawProv, prevP)
    }

    const date = typeof r.date === 'string' ? r.date.slice(0, 10) : ''
    if (date) {
      const prevD = byDate.get(date) || { date, requests: 0, tokens: 0, spend: 0 }
      prevD.spend += spend
      prevD.requests += reqs
      prevD.tokens += tokens
      byDate.set(date, prevD)
    }
  }

  const totalTokens = promptTokens + completionTokens
  const cacheHitPct = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 1000) / 10 : 0

  const topModels: AnalyticsTopModel[] = Array.from(byModel.values())
    .map((m) => {
      let bestProv = m.provider
      let bestProvReqs = -1
      for (const [prov, count] of m.providerReqs.entries()) {
        if (count > bestProvReqs) {
          bestProv = prov
          bestProvReqs = count
        }
      }
      if (!bestProv && m.model.includes('/')) {
        bestProv = m.model.split('/')[0]
      }
      return {
        model: m.model,
        provider: bestProv,
        requests: m.requests,
        requestSharePct: totalRequests > 0 ? Math.round((m.requests / totalRequests) * 1000) / 10 : 0,
        tokens: m.tokens,
        tokenSharePct: totalTokens > 0 ? Math.round((m.tokens / totalTokens) * 100) : 0,
        promptTokens: m.promptTokens,
        completionTokens: m.completionTokens,
        cachedTokens: m.cachedTokens,
        reasoningTokens: m.reasoningTokens,
        spend: m.spend,
        spendSharePct: spend30d > 0 ? Math.round((m.spend / spend30d) * 100) : 0
      }
    })
    .sort((a, b) => (b.requests - a.requests) || (b.tokens - a.tokens) || (b.spend - a.spend))
    .slice(0, 8)

  const topProviders: AnalyticsTopProvider[] = Array.from(byProvider.values())
    .map((p) => ({
      provider: p.provider,
      requests: p.requests,
      requestSharePct: totalRequests > 0 ? Math.round((p.requests / totalRequests) * 1000) / 10 : 0,
      tokens: p.tokens,
      tokenSharePct: totalTokens > 0 ? Math.round((p.tokens / totalTokens) * 100) : 0,
      spend: p.spend,
      spendSharePct: spend30d > 0 ? Math.round((p.spend / spend30d) * 100) : 0
    }))
    .sort((a, b) => (b.requests - a.requests) || (b.tokens - a.tokens) || (b.spend - a.spend))
    .slice(0, 5)

  const dailySeries = Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-30)

  const activeDays = dailySeries.filter((d) => d.requests > 0).length
  const avgRequestsPerActiveDay = activeDays > 0 ? Math.round(totalRequests / activeDays) : 0
  const avgSpendPerActiveDay = activeDays > 0 ? spend30d / activeDays : 0
  const avgCostPerReq = totalRequests > 0 ? spend30d / totalRequests : 0
  const avgCostPer1MTokens = totalTokens > 0 ? (spend30d / totalTokens) * 1_000_000 : 0
  const runwayDays = balance !== null && avgSpendPerActiveDay > 0
    ? Math.round((Math.max(0, balance) / avgSpendPerActiveDay) * 10) / 10
    : null
  const todayUtc = new Date(now).toISOString().slice(0, 10)
  const todayRequests = byDate.get(todayUtc)?.requests ?? 0

  let peakDay: AnalyticsPeakDay | null = null
  for (const d of dailySeries) {
    if (!peakDay || d.requests > peakDay.requests || (d.requests === peakDay.requests && d.tokens > peakDay.tokens)) {
      peakDay = { date: d.date, requests: d.requests, tokens: d.tokens, spend: d.spend }
    }
  }

  return {
    range,
    granularity: spec.granularity,
    source,
    balance,
    totalCredits,
    totalUsage,
    spend30d,
    totalRequests,
    activeDays,
    avgRequestsPerActiveDay,
    avgSpendPerActiveDay,
    avgCostPerReq,
    avgCostPer1MTokens,
    runwayDays,
    todayRequests,
    peakDay,
    totalTokens,
    promptTokens,
    completionTokens,
    cachedTokens,
    reasoningTokens,
    cacheHitPct,
    topModels,
    topProviders,
    dailySeries,
    fetchedAt: now
  }
}

function extractQueryRows(json: any): any[] {
  if (!json || typeof json !== 'object') return []
  if (Array.isArray(json.data?.data)) return json.data.data
  if (Array.isArray(json.data?.rows)) return json.data.rows
  if (Array.isArray(json.rows)) return json.rows
  if (Array.isArray(json.data)) return json.data
  return []
}

const TIME_BUCKET_KEYS = [
  'created_at__minute', 'created_at__hour', 'created_at__day', 'created_at__week', 'created_at__month',
  'date__minute', 'date__hour', 'date__day', 'date__week', 'date__month',
  'time_bucket', 'timestamp', 'bucket', 'time', 'date'
] as const

function pickTimeBucket(obj: any): string {
  if (!obj || typeof obj !== 'object') return ''
  for (const k of TIME_BUCKET_KEYS) {
    if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim()
  }
  for (const k of Object.keys(obj)) {
    if (/__(minute|hour|day|week|month)$/.test(k) && typeof obj[k] === 'string' && obj[k].trim()) {
      return obj[k].trim()
    }
  }
  return ''
}

function normalizeBucketKey(raw: string, granularity: 'minute' | 'hour' | 'day'): string {
  const trimmed = raw.trim()
  if (granularity === 'day') return trimmed.slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(trimmed)) {
    return trimmed.replace(' ', 'T') + 'Z'
  }
  return trimmed
}

function pickMetric(m: any, ...keys: string[]): number {
  if (!m || typeof m !== 'object') return 0
  for (const k of keys) {
    if (typeof m[k] === 'number' && Number.isFinite(m[k])) return m[k]
  }
  return 0
}

function pickDim(d: any, ...keys: string[]): string {
  if (!d || typeof d !== 'object') return ''
  for (const k of keys) {
    if (typeof d[k] === 'string' && d[k].trim()) return d[k].trim()
  }
  return ''
}

export function aggregateAnalyticsQuery(
  creditsJson: any,
  breakdownJson: any,
  seriesJson: any,
  now: number,
  range: AnalyticsRange
): AnalyticsData {
  const spec = RANGE_SPECS[range]
  const cd = (creditsJson && creditsJson.data) || {}
  const totalCredits = numOrNull(cd.total_credits)
  const totalUsage = numOrNull(cd.total_usage)
  const balance = totalCredits !== null && totalUsage !== null ? totalCredits - totalUsage : null

  const bRows = extractQueryRows(breakdownJson)
  const sRows = extractQueryRows(seriesJson)

  let spend30d = 0
  let totalRequests = 0
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let reasoningTokens = 0

  interface ModelAcc extends AnalyticsTopModel {
    providerReqs: Map<string, number>
  }
  const byModel = new Map<string, ModelAcc>()
  const byProvider = new Map<string, { provider: string; requests: number; tokens: number; spend: number }>()
  const byBucket = new Map<string, AnalyticsDailyPoint>()

  for (const r of bRows) {
    if (!r || typeof r !== 'object') continue
    const m = r.metrics && typeof r.metrics === 'object' ? r.metrics : r
    const d = r.dimensions && typeof r.dimensions === 'object' ? r.dimensions : r
    const spend = pickMetric(m, 'total_usage', 'total_cost', 'usage', 'cost')
    const reqs = pickMetric(m, 'request_count', 'requests')
    const pTok = pickMetric(m, 'tokens_prompt', 'prompt_tokens')
    const cTok = pickMetric(m, 'tokens_completion', 'completion_tokens')
    const cchTok = pickMetric(m, 'cached_tokens')
    const rsnTok = pickMetric(m, 'reasoning_tokens')
    const tokens = (pTok + cTok) || pickMetric(m, 'tokens_total', 'total_tokens')

    spend30d += spend
    totalRequests += reqs
    promptTokens += pTok
    completionTokens += cTok
    cachedTokens += cchTok
    reasoningTokens += rsnTok

    const slug = pickDim(d, 'model', 'model_permaslug') || 'unknown'
    const rawProv = pickDim(d, 'provider', 'provider_name')
    let prevM = byModel.get(slug)
    if (!prevM) {
      prevM = {
        model: slug,
        provider: rawProv,
        requests: 0,
        requestSharePct: 0,
        tokens: 0,
        tokenSharePct: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        spend: 0,
        spendSharePct: 0,
        providerReqs: new Map()
      }
      byModel.set(slug, prevM)
    }
    prevM.spend += spend
    prevM.requests += reqs
    prevM.tokens += tokens
    prevM.promptTokens += pTok
    prevM.completionTokens += cTok
    prevM.cachedTokens += cchTok
    prevM.reasoningTokens += rsnTok
    if (rawProv) {
      prevM.providerReqs.set(rawProv, (prevM.providerReqs.get(rawProv) || 0) + reqs)
      const prevP = byProvider.get(rawProv) || { provider: rawProv, requests: 0, tokens: 0, spend: 0 }
      prevP.requests += reqs
      prevP.tokens += tokens
      prevP.spend += spend
      byProvider.set(rawProv, prevP)
    }

    // If seriesRows wasn't provided separately, also check for bucket timestamp in breakdown rows.
    if (sRows.length === 0) {
      const ts = pickTimeBucket(d) || pickTimeBucket(r)
      if (ts) {
        const key = normalizeBucketKey(ts, spec.granularity)
        const prevB = byBucket.get(key) || { date: key, requests: 0, tokens: 0, spend: 0 }
        prevB.spend += spend
        prevB.requests += reqs
        prevB.tokens += tokens
        byBucket.set(key, prevB)
      }
    }
  }

  for (const r of sRows) {
    if (!r || typeof r !== 'object') continue
    const m = r.metrics && typeof r.metrics === 'object' ? r.metrics : r
    const d = r.dimensions && typeof r.dimensions === 'object' ? r.dimensions : r
    const ts = pickTimeBucket(d) || pickTimeBucket(r)
    if (!ts) continue
    const spend = pickMetric(m, 'total_usage', 'total_cost', 'usage', 'cost')
    const reqs = pickMetric(m, 'request_count', 'requests')
    const pTok = pickMetric(m, 'tokens_prompt', 'prompt_tokens')
    const cTok = pickMetric(m, 'tokens_completion', 'completion_tokens')
    const tokens = (pTok + cTok) || pickMetric(m, 'tokens_total', 'total_tokens')
    const key = normalizeBucketKey(ts, spec.granularity)
    const prevB = byBucket.get(key) || { date: key, requests: 0, tokens: 0, spend: 0 }
    prevB.spend += spend
    prevB.requests += reqs
    prevB.tokens += tokens
    byBucket.set(key, prevB)
  }

  // Fallback totals from breakdownJson.data.totals if breakdown rows were empty
  const totals = breakdownJson?.data?.totals
  if (totals && typeof totals === 'object' && bRows.length === 0) {
    totalRequests = pickMetric(totals, 'request_count', 'requests')
    spend30d = pickMetric(totals, 'total_usage', 'total_cost', 'usage', 'cost')
    promptTokens = pickMetric(totals, 'tokens_prompt', 'prompt_tokens')
    completionTokens = pickMetric(totals, 'tokens_completion', 'completion_tokens')
    cachedTokens = pickMetric(totals, 'cached_tokens')
    reasoningTokens = pickMetric(totals, 'reasoning_tokens')
  }

  const totalTokens = promptTokens + completionTokens
  const cacheHitPct = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 1000) / 10 : 0

  const topModels: AnalyticsTopModel[] = Array.from(byModel.values())
    .map((m) => {
      let bestProv = m.provider
      let bestProvReqs = -1
      for (const [prov, count] of m.providerReqs.entries()) {
        if (count > bestProvReqs) { bestProv = prov; bestProvReqs = count }
      }
      if (!bestProv && m.model.includes('/')) bestProv = m.model.split('/')[0]
      return {
        model: m.model,
        provider: bestProv,
        requests: m.requests,
        requestSharePct: totalRequests > 0 ? Math.round((m.requests / totalRequests) * 1000) / 10 : 0,
        tokens: m.tokens,
        tokenSharePct: totalTokens > 0 ? Math.round((m.tokens / totalTokens) * 100) : 0,
        promptTokens: m.promptTokens,
        completionTokens: m.completionTokens,
        cachedTokens: m.cachedTokens,
        reasoningTokens: m.reasoningTokens,
        spend: m.spend,
        spendSharePct: spend30d > 0 ? Math.round((m.spend / spend30d) * 100) : 0
      }
    })
    .sort((a, b) => (b.requests - a.requests) || (b.tokens - a.tokens) || (b.spend - a.spend))
    .slice(0, 8)

  const topProviders: AnalyticsTopProvider[] = Array.from(byProvider.values())
    .map((p) => ({
      provider: p.provider,
      requests: p.requests,
      requestSharePct: totalRequests > 0 ? Math.round((p.requests / totalRequests) * 1000) / 10 : 0,
      tokens: p.tokens,
      tokenSharePct: totalTokens > 0 ? Math.round((p.tokens / totalTokens) * 100) : 0,
      spend: p.spend,
      spendSharePct: spend30d > 0 ? Math.round((p.spend / spend30d) * 100) : 0
    }))
    .sort((a, b) => (b.requests - a.requests) || (b.tokens - a.tokens) || (b.spend - a.spend))
    .slice(0, 5)

  const activeDates = new Set<string>()
  for (const pt of byBucket.values()) {
    if (pt.requests > 0 && pt.date.length >= 10) {
      activeDates.add(pt.date.slice(0, 10))
    }
  }

  const dailySeries = Array.from(byBucket.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-60)

  const activeBuckets = dailySeries.filter((d) => d.requests > 0).length
  let activeDays: number
  let avgRequestsPerActiveDay: number
  let avgSpendPerDay: number
  if (spec.granularity === 'day') {
    activeDays = activeDates.size || activeBuckets
    const avgWindowDays = Math.max(1, activeDays)
    avgRequestsPerActiveDay = activeDays > 0 ? Math.round(totalRequests / avgWindowDays) : 0
    avgSpendPerDay = spend30d / avgWindowDays
  } else {
    activeDays = activeBuckets
    const spanDays = Math.max(1 / 24, spec.ms / 86400_000)
    avgRequestsPerActiveDay = totalRequests > 0 ? Math.round(totalRequests / Math.max(1, activeDates.size || 1)) : 0
    avgSpendPerDay = spend30d / spanDays
  }
  const avgCostPerReq = totalRequests > 0 ? spend30d / totalRequests : 0
  const avgCostPer1MTokens = totalTokens > 0 ? (spend30d / totalTokens) * 1_000_000 : 0
  const runwayDays = balance !== null && avgSpendPerDay > 0
    ? Math.round((Math.max(0, balance) / avgSpendPerDay) * 10) / 10
    : null
  const todayUtc = new Date(now).toISOString().slice(0, 10)
  const todayRequests = dailySeries
    .filter((d) => d.date.slice(0, 10) === todayUtc)
    .reduce((acc, d) => acc + d.requests, 0)

  let peakDay: AnalyticsPeakDay | null = null
  for (const d of dailySeries) {
    if (!peakDay || d.requests > peakDay.requests || (d.requests === peakDay.requests && d.tokens > peakDay.tokens)) {
      peakDay = { date: d.date, requests: d.requests, tokens: d.tokens, spend: d.spend }
    }
  }

  return {
    range,
    granularity: spec.granularity,
    source: 'analytics-api',
    balance,
    totalCredits,
    totalUsage,
    spend30d,
    totalRequests,
    activeDays,
    avgRequestsPerActiveDay,
    avgSpendPerActiveDay: avgSpendPerDay,
    avgCostPerReq,
    avgCostPer1MTokens,
    runwayDays,
    todayRequests,
    peakDay,
    totalTokens,
    promptTokens,
    completionTokens,
    cachedTokens,
    reasoningTokens,
    cacheHitPct,
    topModels,
    topProviders,
    dailySeries,
    fetchedAt: now
  }
}

function discoverSkillTargets(): SkillTargetStatus[] {
  const targets: SkillTargetStatus[] = []
  const botsDir = join(homedir(), '.orca', 'bots')
  const seen = new Set<string>()
  try {
    for (const name of readdirSync(botsDir)) {
      const bd = join(botsDir, name)
      try {
        if (statSync(bd).isDirectory()) {
          const dest = join(bd, 'skills', 'quota-aware-planning')
          seen.add(dest)
          targets.push({
            name,
            path: dest,
            kind: 'bot',
            installed: existsSync(join(dest, 'SKILL.md'))
          })
        }
      } catch { /* skip */ }
    }
  } catch { /* no bots dir */ }
  if (!seen.has(SKILL_DIR)) {
    targets.push({
      name: 'bot',
      path: SKILL_DIR,
      kind: 'bot',
      installed: existsSync(join(SKILL_DIR, 'SKILL.md'))
    })
  }
  targets.push({
    name: 'OpenCode',
    path: OC_SKILL_DIR,
    kind: 'opencode',
    installed: existsSync(join(OC_SKILL_DIR, 'SKILL.md'))
  })
  return targets
}

function buildSkillStatus(): SkillStatus {
  const targets = discoverSkillTargets()
  const bots = targets.filter((t) => t.kind === 'bot')
  const botsTotal = bots.length
  const botsInstalled = bots.filter((t) => t.installed).length
  const opencodeInstalled = targets.some((t) => t.kind === 'opencode' && t.installed)
  const anyInstalled = botsInstalled > 0 || opencodeInstalled
  return {
    ok: true,
    path: anyInstalled ? SKILL_DIR : null,
    botsTotal,
    botsInstalled,
    opencodeInstalled,
    targets
  }
}

function loadMode(): Mode {
  try {
    const m = readFileSync(MODE_FILE, 'utf-8').trim().toLowerCase()
    if (m === 'turbo' || m === 'balance' || m === 'eco' || m === 'auto') return m
  } catch {
    /* нет файла */
  }
  return 'auto'
}

function saveMode(m: Mode): void {
  try {
    writeFileSync(MODE_FILE, m, 'utf-8')
  } catch {
    /* ignore */
  }
}

async function loadThresholds(orca: OrcaWorkerApi): Promise<{ turboAbove: number; ecoBelow: number }> {
  try {
    const t = await orca.storage.get('thresholds')
    if (t && typeof t === 'object') {
      const o = t as { turboAbove?: number; ecoBelow?: number }
      if (typeof o.turboAbove === 'number' && typeof o.ecoBelow === 'number') {
        return { turboAbove: o.turboAbove, ecoBelow: o.ecoBelow }
      }
    }
  } catch {
    /* ignore */
  }
  return { turboAbove: 400, ecoBelow: 150 }
}

function effective(remaining: number, manual: Mode, t: { turboAbove: number; ecoBelow: number }): Exclude<Mode, 'auto'> {
  if (manual !== 'auto') return manual
  if (remaining > t.turboAbove) return 'turbo'
  if (remaining >= t.ecoBelow) return 'balance'
  return 'eco'
}

function nextResetUtc(now: number): number {
  const d = new Date(now)
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.getTime()
}

const LOG: { ts: number; level: string; line: string }[] = []

export default function activate(orca: OrcaWorkerApi): void {
  // Hydrate persisted logs + automation id.
  orca.storage.get('logs').then((v) => {
    if (Array.isArray(v)) { LOG.length = 0; for (const e of v.slice(-50)) LOG.push(e as any) }
  }).catch(() => { /* ignore */ })
  orca.storage.get('automationId').then((v) => {
    if (typeof v === 'string' && v) automationIdCache = v
  }).catch(() => { /* ignore */ })
  orca.storage.get('analyticsCacheByRange').then((storedMap) => {
    if (!storedMap || typeof storedMap !== 'object') return
    let bestTs = -1
    let bestBal: number | null = null
    for (const v of Object.values(storedMap as Record<string, { v?: number; data?: AnalyticsData; fetchedAt?: number }>)) {
      if (v && typeof v === 'object' && v.v === ANALYTICS_CACHE_VERSION && v.data && typeof v.data.balance === 'number' && isFinite(v.data.balance)) {
        const ts = typeof v.fetchedAt === 'number' ? v.fetchedAt : 0
        if (ts >= bestTs) {
          bestTs = ts
          bestBal = v.data.balance
        }
      }
    }
    if (bestBal !== null) latestCachedBalance = bestBal
  }).catch(() => { /* ignore */ })
  let lastSnapshot: QuotaSnapshot | null = null
  let lastGoodSnapshot: QuotaSnapshot | null = null
  let consecutiveNetErrors = 0
  const rec = (level: string, line: string): void => {
    LOG.push({ ts: Date.now(), level, line })
    if (LOG.length > 50) LOG.splice(0, LOG.length - 50)
    try { orca.log(line) } catch { /* ignore */ }
    orca.storage.set('logs', LOG.slice(-50)).catch(() => { /* ignore */ })
  }
  let lastQuotaHttpErr: string | null = null

  // Migrate a legacy plaintext key (storage or key.txt) into the encrypted blob.
  orca.storage.get('orKeyEnc').then(async (existingEnc) => {
    if (typeof existingEnc === 'string' && existingEnc) return
    let legacy: string | null = null
    let fromStorage = false
    try {
      const s = await orca.storage.get('orKey')
      if (typeof s === 'string' && s.trim()) {
        legacy = s.trim()
        fromStorage = true
      }
    } catch { /* ignore */ }
    const kf = getKeyFilePath()
    if (!legacy && kf) { try { const k = readFileSync(kf, 'utf-8').trim(); if (k) legacy = k } catch { /* ignore */ } }
    if (legacy) {
      try {
        const enc = encryptKey(legacy)
        await orca.storage.set('orKeyEnc', enc)
        await orca.storage.delete('orKey').catch(() => { /* ignore */ })
        if (!readVault().orKeyEnc) updateVault({ orKeyEnc: enc })
        rec('info', fromStorage ? 'migrated OpenRouter key from legacy storage (encrypted)' : 'migrated OpenRouter key from key.txt (encrypted)')
      } catch { /* ignore */ }
    }
  }).catch(() => { /* ignore */ })
  orca.panels.handle('quota.setMode', async ({ mode }) => {
    saveMode(mode)
    return { ok: true, manualMode: mode }
  })

  orca.panels.handle('quota.setThresholds', async ({ turboAbove, ecoBelow }) => {
    const t = { turboAbove: Math.max(0, Math.round(turboAbove)), ecoBelow: Math.max(0, Math.round(ecoBelow)) }
    await orca.storage.set('thresholds', t)
    return { ok: true, ...t }
  })

  orca.panels.handle('quota.setModeConfig', async ({ mode, config }) => {
    const clean = sanitizeConfig(mode, config)
    const all = await loadModeConfigs(orca)
    all[mode] = clean
    await orca.storage.set('modeConfigs', all)
    return { ok: true, mode, config: clean }
  })

  orca.panels.handle('quota.setStatusBarConfig', async ({ config }) => {
    const cur = await loadStatusBarConfig(orca)
    const merged = { ...cur, ...(config && typeof config === 'object' ? config : {}) }
    const clean = sanitizeStatusBarConfig(merged)
    await orca.storage.set('statusBarConfig', clean)
    if (lastSnapshot) {
      lastSnapshot = { ...lastSnapshot, statusBarConfig: clean }
      updateStatusBar(orca, lastSnapshot, clean)
      try { orca.panels.post('quota.updated', lastSnapshot) } catch { /* ignore */ }
    }
    return { ok: true, config: clean }
  })

  orca.panels.handle('quota.setKey', async ({ key, pin }) => {
    const k = key.trim()
    try {
      if (k) {
        const enc = encryptKey(k)
        await orca.storage.set('orKeyEnc', enc)
        await orca.storage.delete('orKey').catch(() => { /* ignore */ })
        writeKeyTxt(k) // export for the bash skill
        // Optionally set/rotate the PIN hash used to reveal the key.
        let pinH: string | undefined
        if (typeof pin === 'string' && pin.trim()) {
          pinH = sha256(pin.trim())
          await orca.storage.set('pinHash', pinH)
          rec('info', 'reveal PIN set')
        }
        updateVault({ orKeyEnc: enc, ...(pinH ? { pinHash: pinH } : {}) })
        rec('info', 'OpenRouter key saved (encrypted)')
      } else {
        await orca.storage.delete('orKeyEnc').catch(() => { /* ignore */ })
        await orca.storage.delete('orKey').catch(() => { /* ignore */ })
        const hasMgmt = !!(await orca.storage.get('orMgmtKeyEnc').catch(() => null)) || !!readVault().orMgmtKeyEnc
        if (!hasMgmt) {
          await orca.storage.delete('pinHash').catch(() => { /* ignore */ })
          updateVault({ orKeyEnc: null, pinHash: null })
        } else {
          updateVault({ orKeyEnc: null })
        }
        const kf = getKeyFilePath()
        if (kf) { try { rmSync(kf, { force: true }) } catch { /* ignore */ } }
        rec('warn', 'OpenRouter key cleared')
      }
      lastQuotaHttpErr = null
      lastGoodSnapshot = null
      consecutiveNetErrors = 0
      return { ok: true, hasKey: !!k }
    } catch (e) {
      rec('error', 'setKey failed: ' + String(e))
      return { ok: false, hasKey: false }
    }
  })

  // Whether a reveal PIN is set, and verify/reveal keys with it.
  orca.panels.handle('quota.hasPin', async () => {
    try { const h = await loadPinHash(orca); return { ok: true, hasPin: !!h } }
    catch { return { ok: true, hasPin: false } }
  })

  // Set/replace only the PIN hash (does not touch the stored keys).
  orca.panels.handle('quota.setPin', async ({ pin }) => {
    try {
      const p = String(pin || '').trim()
      if (p) {
        const h = sha256(p)
        await orca.storage.set('pinHash', h)
        updateVault({ pinHash: h })
        rec('info', 'reveal PIN set')
      } else {
        await orca.storage.delete('pinHash').catch(() => { /* ignore */ })
        updateVault({ pinHash: null })
      }
      return { ok: true }
    } catch (e) { return { ok: false, error: String(e) } }
  })

  orca.panels.handle('quota.revealKey', async ({ pin }) => {
    return revealEncryptedKey(orca, pin, 'orKeyEnc', 'orKeyEnc')
  })

  orca.panels.handle('quota.revealManagementKey', async ({ pin }) => {
    return revealEncryptedKey(orca, pin, 'orMgmtKeyEnc', 'orMgmtKeyEnc')
  })

  orca.panels.handle('quota.setLang', async ({ lang }) => {
    if (lang === 'en' || lang === 'ru' || lang === 'zh') await orca.storage.set('lang', lang)
    return { ok: true, lang }
  })

  orca.panels.handle('quota.installSkill', async () => {
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const src = join(here, '..', 'skill', 'quota-aware-planning')
      if (!existsSync(src)) return { ok: false, error: 'bundled skill not found' }
      // Decrypt the key once (to export key.txt into every bot + mirror).
      let keyPlain: string | null = null
      try {
        const enc = await orca.storage.get('orKeyEnc')
        if (typeof enc === 'string' && enc) keyPlain = decryptKey(enc)
      } catch { /* ignore */ }

      // Install into EVERY Orca bot's skills dir + OpenCode global mirror.
      const targets = discoverSkillTargets().map((t) => t.path)

      const installed: string[] = []
      for (const dest of targets) {
        try {
          // Preserve user-edited files per target so reinstall doesn't reset them.
          const keep: Record<string, string> = {}
          for (const f of ['config.json', 'key.txt', 'mode.txt']) {
            const fp = join(dest, f)
            if (existsSync(fp)) keep[f] = readFileSync(fp, 'utf-8')
          }
          mkdirSync(dirname(dest), { recursive: true })
          cpSync(src, dest, { recursive: true, force: true })
          for (const [f, content] of Object.entries(keep)) writeFileSync(join(dest, f), content, 'utf-8')
          // Export the regular key so each bot's bash check.sh works (never export management key).
          if (keyPlain) { try { writeFileSync(join(dest, 'key.txt'), keyPlain, 'utf-8') } catch { /* ignore */ } }
          installed.push(dest)
        } catch (err) {
          rec('warn', 'skill install skipped ' + dest + ': ' + String(err))
        }
      }
      try { await orca.storage.set('skillInstalledPath', SKILL_DIR) } catch { /* ignore */ }
      rec('info', 'skill installed -> ' + installed.length + '/' + targets.length + ' targets')
      return { ok: true, path: SKILL_DIR, count: installed.length }
    } catch (e) {
      rec('error', 'installSkill failed: ' + String(e))
      return { ok: false, error: String(e) }
    }
  })

  orca.panels.handle('quota.uninstallSkill', async () => {
    try {
      const targets = discoverSkillTargets().map((t) => t.path)
      for (const t of targets) { try { rmSync(t, { recursive: true, force: true }) } catch { /* ignore */ } }
      try { await orca.storage.delete('skillInstalledPath') } catch { /* ignore */ }
      removeAutomation(orca)
      rec('info', 'skill uninstalled')
      return { ok: true }
    } catch (e) {
      rec('error', 'uninstallSkill failed: ' + String(e))
      return { ok: false, error: String(e) }
    }
  })

  orca.panels.handle('quota.getInstalled', async () => {
    try {
      return buildSkillStatus()
    } catch {
      return { ok: false, path: null, botsTotal: 0, botsInstalled: 0, opencodeInstalled: false, targets: [] }
    }
  })

  orca.panels.handle('quota.getSkillStatus', async () => {
    try {
      return buildSkillStatus()
    } catch {
      return { ok: false, path: null, botsTotal: 0, botsInstalled: 0, opencodeInstalled: false, targets: [] }
    }
  })

  orca.panels.handle('quota.setManagementKey', async ({ key }) => {
    const k = String(key || '').trim()
    try {
      analyticsCacheByRange = {}
      analyticsMetaCache = null
      latestCachedBalance = null
      analyticsBackoffUntil = 0
      analyticsBackoffCount = 0
      await orca.storage.delete('analyticsCache').catch(() => { /* ignore */ })
      await orca.storage.delete('analyticsCacheByRange').catch(() => { /* ignore */ })
      if (k) {
        const enc = encryptKey(k)
        await orca.storage.set('orMgmtKeyEnc', enc)
        updateVault({ orMgmtKeyEnc: enc })
        rec('info', 'OpenRouter management key saved (encrypted)')
      } else {
        await orca.storage.delete('orMgmtKeyEnc').catch(() => { /* ignore */ })
        updateVault({ orMgmtKeyEnc: null })
        rec('warn', 'OpenRouter management key cleared')
      }
      return { ok: true, hasMgmtKey: !!k }
    } catch (e) {
      rec('error', 'setManagementKey failed: ' + String(e))
      return { ok: false, hasMgmtKey: false, error: String(e) }
    }
  })

  orca.panels.handle('quota.clearManagementKey', async () => {
    analyticsCacheByRange = {}
    analyticsMetaCache = null
    latestCachedBalance = null
    analyticsBackoffUntil = 0
    analyticsBackoffCount = 0
    try { await orca.storage.delete('orMgmtKeyEnc') } catch { /* ignore */ }
    try { await orca.storage.delete('analyticsCache') } catch { /* ignore */ }
    try { await orca.storage.delete('analyticsCacheByRange') } catch { /* ignore */ }
    updateVault({ orMgmtKeyEnc: null })
    rec('warn', 'OpenRouter management key cleared')
    return { ok: true, hasMgmtKey: false }
  })

  async function resolveAnalyticsMeta(mgmtKey: string, now: number): Promise<
    | { ok: true; meta: AnalyticsMetaInfo }
    | { ok: false; status: 'unauthorized' | 'forbidden' | 'rate-limited'; retryAfterSec?: number; error: string }
  > {
    if (analyticsMetaCache && (now - analyticsMetaCache.fetchedAt) < 30 * 60_000) {
      return { ok: true, meta: analyticsMetaCache }
    }
    const defaultMeta: AnalyticsMetaInfo = {
      metrics: ['request_count', 'total_usage', 'tokens_prompt', 'tokens_completion', 'cached_tokens', 'reasoning_tokens'],
      dimensions: ['model', 'provider'],
      timeDimension: null,
      fetchedAt: now
    }
    try {
      const metaRes = await mgmtReadOnlyRequest('https://openrouter.ai/api/v1/analytics/meta', mgmtKey, { method: 'GET' })
      if (metaRes.status === 429) {
        const waitMs = parseRetryAfterMs(metaRes.headers?.get?.('retry-after') || null, analyticsBackoffCount)
        analyticsBackoffCount += 1
        analyticsBackoffUntil = now + waitMs
        const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000))
        return { ok: false, status: 'rate-limited', retryAfterSec, error: `OpenRouter 429 (${retryAfterSec}s)` }
      }
      if (metaRes.status === 401) return { ok: false, status: 'unauthorized', error: 'OpenRouter 401' }
      if (metaRes.status === 403) return { ok: false, status: 'forbidden', error: 'OpenRouter 403' }
      if (metaRes.ok) {
        const mj = await metaRes.json()
        const md = mj?.data || mj || {}
        const availMetrics: string[] = Array.isArray(md.metrics) ? md.metrics.map((x: any) => String(x?.name || x)) : []
        const availDims: string[] = Array.isArray(md.dimensions) ? md.dimensions.map((x: any) => String(x?.name || x)) : []
        const metrics: string[] = []
        if (availMetrics.includes('request_count')) metrics.push('request_count')
        else if (availMetrics.includes('requests')) metrics.push('requests')
        else metrics.push('request_count')

        if (availMetrics.includes('total_usage')) metrics.push('total_usage')
        else if (availMetrics.includes('total_cost')) metrics.push('total_cost')
        else metrics.push('total_usage')

        if (availMetrics.length === 0 || availMetrics.includes('tokens_prompt')) metrics.push('tokens_prompt')
        else if (availMetrics.includes('prompt_tokens')) metrics.push('prompt_tokens')

        if (availMetrics.length === 0 || availMetrics.includes('tokens_completion')) metrics.push('tokens_completion')
        else if (availMetrics.includes('completion_tokens')) metrics.push('completion_tokens')

        for (const m of ['cached_tokens', 'reasoning_tokens']) {
          if (availMetrics.length === 0 || availMetrics.includes(m)) metrics.push(m)
        }
        const dimensions: string[] = []
        if (availDims.length === 0 || availDims.includes('model')) dimensions.push('model')
        if (availDims.length === 0 || availDims.includes('provider')) dimensions.push('provider')
        else if (availDims.includes('provider_name')) dimensions.push('provider_name')

        const timeDimension = availDims.includes('timestamp') ? 'timestamp' : (availDims.includes('bucket') ? 'bucket' : null)
        analyticsMetaCache = { metrics, dimensions: dimensions.length ? dimensions : ['model', 'provider'], timeDimension, fetchedAt: now }
        return { ok: true, meta: analyticsMetaCache }
      }
    } catch { /* fallback to defaults */ }
    analyticsMetaCache = defaultMeta
    return { ok: true, meta: defaultMeta }
  }

  orca.panels.handle('quota.getAnalytics', async (input) => {
    const force = !!(input && input.force)
    const range = normalizeRange(input && input.range)
    const spec = RANGE_SPECS[range]
    const mgmtKey = await loadMgmtKey(orca)
    if (!mgmtKey) {
      return { ok: false, status: 'no-key', hasMgmtKey: false, data: null }
    }

    const now = Date.now()
    if (Object.keys(analyticsCacheByRange).length === 0) {
      try {
        const storedMap = await orca.storage.get('analyticsCacheByRange') as Record<string, { v?: number; data?: AnalyticsData; fetchedAt?: number }> | undefined
        if (storedMap && typeof storedMap === 'object') {
          for (const [k, v] of Object.entries(storedMap)) {
            if (v && typeof v === 'object' && v.v === ANALYTICS_CACHE_VERSION && v.data && typeof v.fetchedAt === 'number') {
              analyticsCacheByRange[normalizeRange(k)] = { v: ANALYTICS_CACHE_VERSION, data: v.data, fetchedAt: v.fetchedAt }
              if (typeof v.data.balance === 'number') latestCachedBalance = v.data.balance
            }
          }
        }
      } catch { /* ignore */ }
    }

    const cachedEntry = analyticsCacheByRange[range]
    if (!force && cachedEntry && (now - cachedEntry.fetchedAt) < spec.ttlMs) {
      return { ok: true, status: 'ok', hasMgmtKey: true, cached: true, data: cachedEntry.data }
    }

    if (now < analyticsBackoffUntil) {
      const retryAfterSec = Math.max(1, Math.ceil((analyticsBackoffUntil - now) / 1000))
      return {
        ok: false,
        status: 'rate-limited',
        hasMgmtKey: true,
        retryAfterSec,
        data: cachedEntry ? cachedEntry.data : null,
        error: `HTTP 429 (${retryAfterSec}s)`
      }
    }

    try {
      const metaResult = await resolveAnalyticsMeta(mgmtKey, now)
      if (!metaResult.ok) {
        if (metaResult.status === 'rate-limited') rec('warn', `analytics meta HTTP 429; backing off ${metaResult.retryAfterSec}s`)
        else rec('warn', `analytics meta HTTP ${metaResult.error}`)
        return {
          ok: false,
          status: metaResult.status,
          hasMgmtKey: true,
          retryAfterSec: metaResult.retryAfterSec,
          data: metaResult.status === 'rate-limited' && cachedEntry ? cachedEntry.data : null,
          error: metaResult.error
        }
      }

      const startIso = new Date(now - spec.ms).toISOString()
      const endIso = new Date(now).toISOString()
      const queryBase = {
        time_range: { start: startIso, end: endIso },
        granularity: spec.granularity,
        metrics: metaResult.meta.metrics
      }
      const seriesDims = metaResult.meta.timeDimension ? [metaResult.meta.timeDimension] : []

      const [creditsRes, breakdownRes, seriesRes] = await Promise.all([
        mgmtReadOnlyRequest('https://openrouter.ai/api/v1/credits', mgmtKey, { method: 'GET' }),
        mgmtReadOnlyRequest('https://openrouter.ai/api/v1/analytics/query', mgmtKey, {
          method: 'POST',
          body: { ...queryBase, dimensions: metaResult.meta.dimensions }
        }),
        mgmtReadOnlyRequest('https://openrouter.ai/api/v1/analytics/query', mgmtKey, {
          method: 'POST',
          body: { ...queryBase, dimensions: seriesDims }
        })
      ])

      if (creditsRes.status === 429 || breakdownRes.status === 429 || seriesRes.status === 429) {
        const ra = creditsRes.headers?.get?.('retry-after') || breakdownRes.headers?.get?.('retry-after') || seriesRes.headers?.get?.('retry-after') || null
        const waitMs = parseRetryAfterMs(ra, analyticsBackoffCount)
        analyticsBackoffCount += 1
        analyticsBackoffUntil = now + waitMs
        const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000))
        rec('warn', `analytics HTTP 429; backing off ${retryAfterSec}s`)
        return {
          ok: false,
          status: 'rate-limited',
          hasMgmtKey: true,
          retryAfterSec,
          data: cachedEntry ? cachedEntry.data : null,
          error: `OpenRouter 429 (${retryAfterSec}s)`
        }
      }

      if (breakdownRes.status === 401 || seriesRes.status === 401) {
        rec('warn', 'analytics HTTP 401: management key invalid, expired, or revoked')
        return { ok: false, status: 'unauthorized', hasMgmtKey: true, data: null, error: 'OpenRouter 401' }
      }
      if (breakdownRes.status === 403 || seriesRes.status === 403) {
        rec('warn', 'analytics HTTP 403: management key required')
        return { ok: false, status: 'forbidden', hasMgmtKey: true, data: null, error: 'OpenRouter 403' }
      }

      let creditsJson: any = null
      if (creditsRes.ok) {
        creditsJson = await creditsRes.json()
      } else {
        rec('warn', `analytics credits HTTP ${creditsRes.status}; returning analytics without balance`)
      }

      let data: AnalyticsData
      if (breakdownRes.ok && seriesRes.ok) {
        const [breakdownJson, seriesJson] = await Promise.all([breakdownRes.json(), seriesRes.json()])
        data = aggregateAnalyticsQuery(creditsJson, breakdownJson, seriesJson, now, range)
      } else {
        // Graceful fallback to GET /api/v1/activity on 400/404/422/5xx
        rec('warn', `analytics/query HTTP ${breakdownRes.status}/${seriesRes.status}; falling back to /api/v1/activity (${range})`)
        const activityRes = await mgmtReadOnlyRequest('https://openrouter.ai/api/v1/activity', mgmtKey, { method: 'GET' })
        if (activityRes.status === 429) {
          const ra = activityRes.headers?.get?.('retry-after') || null
          const waitMs = parseRetryAfterMs(ra, analyticsBackoffCount)
          analyticsBackoffCount += 1
          analyticsBackoffUntil = now + waitMs
          const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000))
          return {
            ok: false,
            status: 'rate-limited',
            hasMgmtKey: true,
            retryAfterSec,
            data: cachedEntry ? cachedEntry.data : null,
            error: `OpenRouter 429 (${retryAfterSec}s)`
          }
        }
        if (activityRes.status === 401) {
          return { ok: false, status: 'unauthorized', hasMgmtKey: true, data: null, error: 'OpenRouter 401' }
        }
        if (activityRes.status === 403) {
          return { ok: false, status: 'forbidden', hasMgmtKey: true, data: null, error: 'OpenRouter 403' }
        }
        if (!activityRes.ok) {
          rec('error', `analytics activity HTTP ${activityRes.status}`)
          return { ok: false, status: 'error', hasMgmtKey: true, data: cachedEntry ? cachedEntry.data : null, error: `OpenRouter ${activityRes.status}` }
        }
        const activityJson = await activityRes.json()
        data = aggregateAnalytics(creditsJson, activityJson, now, range, 'activity-fallback')
      }

      if (typeof data.balance === 'number') latestCachedBalance = data.balance
      analyticsBackoffCount = 0
      analyticsBackoffUntil = 0
      analyticsCacheByRange[range] = { v: ANALYTICS_CACHE_VERSION, data, fetchedAt: now }
      orca.storage.set('analyticsCacheByRange', analyticsCacheByRange as any).catch(() => { /* ignore */ })
      return { ok: true, status: 'ok', hasMgmtKey: true, cached: false, data }
    } catch (e) {
      rec('error', 'getAnalytics failed: ' + String(e))
      return { ok: false, status: 'error', hasMgmtKey: true, data: cachedEntry ? cachedEntry.data : null, error: String(e) }
    }
  })

  orca.panels.handle('quota.getLogs', async () => ({ ok: true, lines: LOG.slice(-50) }))

  orca.panels.handle('quota.clearLogs', async () => {
    LOG.length = 0
    try { await orca.storage.set('logs', []) } catch { /* ignore */ }
    rec('info', 'logs cleared')
    return { ok: true }
  })

  orca.panels.handle('quota.getSkillConfig', async () => {
    try {
      const p = join(SKILL_DIR, 'config.json')
      return { ok: true, config: readFileSync(p, 'utf-8') }
    } catch (e) {
      // No skill installed yet — return bundled defaults so the form still works.
      try {
        const here = dirname(fileURLToPath(import.meta.url))
        const def = join(here, '..', 'skill', 'quota-aware-planning', 'config.json')
        return { ok: true, config: readFileSync(def, 'utf-8') }
      } catch {
        return { ok: false, error: String(e) }
      }
    }
  })

  orca.panels.handle('quota.setSkillConfig', async ({ config }) => {
    try {
      mkdirSync(SKILL_DIR, { recursive: true })
      const p = join(SKILL_DIR, 'config.json')
      writeFileSync(p, String(config), 'utf-8')
      // Create/update a real Orca bot-automation from cronMinutes (Automations tab).
      let automationId: string | null = null
      let automationError: string | null = null
      try {
        const cfg = JSON.parse(String(config))
        const mins = Math.max(1, parseInt(cfg.cronMinutes, 10) || 30)
        const r = await syncAutomation(mins)
        automationId = r.id || null
        automationError = r.ok ? null : (r.error || 'failed')
      } catch (e) { automationError = String(e) }
      if (automationId) { try { await orca.storage.set('automationId', automationId) } catch { /* ignore */ } }
      rec(automationError ? 'warn' : 'info', 'config saved; automation=' + (automationId || 'none') + (automationError ? ' (' + automationError + ')' : ''))
      return { ok: true, automationId, automationError }
    } catch (e) {
      rec('error', 'setSkillConfig failed: ' + String(e))
      return { ok: false, error: String(e) }
    }
  })

const RATE_WINDOW_MS = 15 * 60 * 1000
const RATE_MAX_SAMPLES = 500
const RATE_DAY_MS = 24 * 60 * 60 * 1000

interface RateSample {
  ts: number
  used: number
  remaining: number
  limit: number
  usageDaily?: number | null
}

interface StoredRateState {
  dateUtc: string
  peakRpm: number
  samples: RateSample[]
}

function loadSkillRpmCap(): number {
  const candidates = [join(SKILL_DIR, 'config.json')]
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    candidates.push(join(here, '..', 'skill', 'quota-aware-planning', 'config.json'))
  } catch { /* ignore */ }
  for (const p of candidates) {
    try {
      const cfg = JSON.parse(readFileSync(p, 'utf-8'))
      if (cfg && typeof cfg.rpmCap === 'number' && Number.isFinite(cfg.rpmCap) && cfg.rpmCap > 0) {
        return Math.round(cfg.rpmCap)
      }
    } catch { /* try next */ }
  }
  return 20
}

function resolveRpmCap(keyData: any): number {
  const rl = keyData && keyData.rate_limit
  if (rl && typeof rl.requests === 'number' && Number.isFinite(rl.requests) && rl.requests > 0) {
    const iv = typeof rl.interval === 'string' ? rl.interval.trim().toLowerCase() : ''
    if (iv === '1m' || iv === '60s') return Math.round(rl.requests)
    if (iv === '10s') return Math.round(rl.requests * 6)
    if (iv === '1s') return Math.round(rl.requests * 60)
  }
  return loadSkillRpmCap()
}

function emptyLiveRate(rpmCap: number, resetAt: number, now: number): LiveRateStats {
  void resetAt
  void now
  return {
    rpm: null,
    rps: null,
    rpmPeak: null,
    rpmCap,
    rph: null,
    safeRph: 0,
    etaEmptySec: null,
    samplesCount: 0
  }
}

function emptyLiveSpend(): LiveSpendStats {
  return {
    usdPerHour: null,
    weekAvgPerDay: 0,
    keyLimitPctRemaining: null,
    keyLimitRunwayDays: null
  }
}

function computeLiveSpend(
  samples: RateSample[],
  now: number,
  keyUsage: KeyUsageStats
): LiveSpendStats {
  let usdPerHour: number | null = null
  const curDaily = keyUsage.daily
  if (samples.length >= 2 && curDaily !== null) {
    const windowCutoff = now - RATE_WINDOW_MS
    let ref: RateSample | null = null
    for (let i = 0; i < samples.length - 1; i++) {
      if (samples[i].ts >= windowCutoff && samples[i].ts < now && typeof samples[i].usageDaily === 'number') {
        ref = samples[i]
        break
      }
    }
    if (ref && typeof ref.usageDaily === 'number') {
      const dtHours = (now - ref.ts) / 3_600_000
      usdPerHour = dtHours > 0 ? Math.max(0, curDaily - ref.usageDaily) / dtHours : 0
    } else {
      let prev: RateSample | null = null
      for (let i = samples.length - 2; i >= 0; i--) {
        if (samples[i].ts < now && typeof samples[i].usageDaily === 'number') {
          prev = samples[i]
          break
        }
      }
      if (prev && typeof prev.usageDaily === 'number') {
        const dtMin = (now - prev.ts) / 60_000
        if (curDaily <= prev.usageDaily || dtMin > 60) {
          usdPerHour = 0
        } else {
          const dtHours = (now - prev.ts) / 3_600_000
          usdPerHour = dtHours > 0 ? Math.max(0, curDaily - prev.usageDaily) / dtHours : 0
        }
      }
    }
    if (usdPerHour !== null) {
      usdPerHour = Math.round(usdPerHour * 10000) / 10000
    }
  }

  const utcDay = new Date(now).getUTCDay()
  const elapsedDaysInWeek = utcDay === 0 ? 7 : utcDay
  const weekAvgPerDay = keyUsage.weekly !== null
    ? Math.round((Math.max(0, keyUsage.weekly) / elapsedDaysInWeek) * 10000) / 10000
    : 0

  let keyLimitPctRemaining: number | null = null
  let keyLimitRunwayDays: number | null = null
  if (keyUsage.limit !== null && keyUsage.limit > 0 && keyUsage.limitRemaining !== null) {
    keyLimitPctRemaining = Math.max(0, Math.min(100, Math.round((keyUsage.limitRemaining / keyUsage.limit) * 1000) / 10))
    const burnPerDay = Math.max(curDaily ?? 0, weekAvgPerDay)
    if (burnPerDay > 0) {
      keyLimitRunwayDays = Math.round((Math.max(0, keyUsage.limitRemaining) / burnPerDay) * 10) / 10
    }
  }

  return {
    usdPerHour,
    weekAvgPerDay,
    keyLimitPctRemaining,
    keyLimitRunwayDays
  }
}

async function recordAndComputeLiveRate(
  orca: OrcaWorkerApi,
  now: number,
  used: number,
  remaining: number,
  limit: number,
  resetAt: number,
  rpmCap: number,
  keyUsage: KeyUsageStats
): Promise<{ liveRate: LiveRateStats; liveSpend: LiveSpendStats }> {
  const todayUtc = new Date(now).toISOString().slice(0, 10)
  let peakRpm = 0
  let samples: RateSample[] = []

  try {
    const raw = await orca.storage.get('rateSamples') as Partial<StoredRateState> | undefined
    if (raw && typeof raw === 'object' && raw.dateUtc === todayUtc && Array.isArray(raw.samples)) {
      const cutoff = now - RATE_DAY_MS
      samples = raw.samples.filter(
        (s): s is RateSample =>
          !!s &&
          typeof s.ts === 'number' && Number.isFinite(s.ts) && s.ts >= cutoff && s.ts <= now &&
          typeof s.used === 'number' && Number.isFinite(s.used)
      )
      if (typeof raw.peakRpm === 'number' && Number.isFinite(raw.peakRpm) && raw.peakRpm > 0) {
        peakRpm = raw.peakRpm
      }
    }
  } catch { /* ignore */ }

  // Reset cleanly if `used` decreased (day rollover / key change).
  if (samples.length > 0 && used < samples[samples.length - 1].used) {
    samples = []
    peakRpm = 0
  }

  const curSample: RateSample = { ts: now, used, remaining, limit, usageDaily: keyUsage.daily }
  if (samples.length > 0 && samples[samples.length - 1].ts === now) {
    samples[samples.length - 1] = curSample
  } else {
    samples.push(curSample)
  }
  if (samples.length > RATE_MAX_SAMPLES) {
    samples = samples.slice(-RATE_MAX_SAMPLES)
  }

  let rpm: number | null = null
  if (samples.length >= 2) {
    const windowCutoff = now - RATE_WINDOW_MS
    let ref: RateSample | null = null
    for (let i = 0; i < samples.length - 1; i++) {
      if (samples[i].ts >= windowCutoff && samples[i].ts < now) {
        ref = samples[i]
        break
      }
    }
    if (ref) {
      const dtMin = (now - ref.ts) / 60_000
      rpm = dtMin > 0 ? Math.max(0, used - ref.used) / dtMin : 0
    } else {
      const prev = samples[samples.length - 2]
      const dtMin = (now - prev.ts) / 60_000
      if (used === prev.used || dtMin > 60) {
        rpm = 0
      } else {
        rpm = dtMin > 0 ? Math.max(0, used - prev.used) / dtMin : 0
      }
    }
    rpm = Math.round(rpm * 100) / 100
    if (rpm > peakRpm) peakRpm = rpm
  }

  const rps = rpm !== null ? Math.round((rpm / 60) * 1000) / 1000 : null
  const rph = rpm !== null ? Math.round(rpm * 60 * 10) / 10 : null
  const rpmPeak = rpm !== null ? Math.round(peakRpm * 100) / 100 : null

  const hoursUntilReset = Math.max(1 / 60, (resetAt - now) / 3_600_000)
  const safeRph = Math.round((Math.max(0, remaining) / hoursUntilReset) * 10) / 10

  let etaEmptySec: number | null = null
  if (rph !== null && rph > 0 && remaining > 0) {
    const secToEmpty = Math.round((remaining / rph) * 3600)
    const secUntilReset = Math.max(0, Math.round((resetAt - now) / 1000))
    if (secToEmpty < secUntilReset) {
      etaEmptySec = secToEmpty
    }
  } else if (rph !== null && rph > 0 && remaining <= 0) {
    etaEmptySec = 0
  }

  try {
    await orca.storage.set('rateSamples', { dateUtc: todayUtc, peakRpm, samples } satisfies StoredRateState)
  } catch { /* ignore */ }

  const liveSpend = computeLiveSpend(samples, now, keyUsage)

  return {
    liveRate: {
      rpm,
      rps,
      rpmPeak,
      rpmCap,
      rph,
      safeRph,
      etaEmptySec,
      samplesCount: samples.length
    },
    liveSpend
  }
}

function updateStatusBar(orca: OrcaWorkerApi, snapshot: QuotaSnapshot, config: StatusBarConfig = snapshot.statusBarConfig || DEFAULT_STATUS_BAR_CONFIG): void {
  try {
    if (!orca.host || typeof orca.host.has !== 'function' || !orca.host.has('statusBar.update')) return
    const payload = formatStatusBar(snapshot, latestCachedBalance, snapshot.updatedAt || Date.now(), config)
    orca.host.call('statusBar.update', payload).catch(() => { /* ignore */ })
  } catch { /* ignore */ }
}

async function fetchQuotaSnapshot(orca: OrcaWorkerApi): Promise<QuotaSnapshot> {
  const now = Date.now()
  const manualMode = loadMode()
  const thresholds = await loadThresholds(orca)
  const modeConfigs = await loadModeConfigs(orca)
  const statusBarConfig = await loadStatusBarConfig(orca)
  const lang = await loadLang(orca)
  const { key, fromTxt } = await loadKey(orca)
  const hasMgmtKey = !!(await loadMgmtKey(orca))
  const resetAt = nextResetUtc(now)
  const defaultCap = loadSkillRpmCap()
  const emptyUsage: KeyUsageStats = { daily: null, weekly: null, monthly: null, total: null, limit: null, limitRemaining: null }
  const base = { resetAt, updatedAt: now, manualMode, turboAbove: thresholds.turboAbove, ecoBelow: thresholds.ecoBelow, hasKey: !!key, keyFromTxt: fromTxt, hasMgmtKey, modeConfigs, statusBarConfig, cachedBalance: latestCachedBalance, lang, version: PLUGIN_VERSION }
  if (!key) {
    lastGoodSnapshot = null
    consecutiveNetErrors = 0
    rec('warn', 'no OpenRouter key set')
    const snap: QuotaSnapshot = { ok: false, stale: false, error: 'Ключ OpenRouter не задан (вставьте в плагине или key.txt)', used: 0, limit: 0, remaining: 0, creditsRemaining: null, isFreeTier: false, keyUsage: emptyUsage, liveRate: emptyLiveRate(defaultCap, resetAt, now), liveSpend: emptyLiveSpend(), ...base, effectiveMode: effective(0, manualMode, thresholds) }
    lastSnapshot = snap
    updateStatusBar(orca, snap, statusBarConfig)
    return snap
  }
  const handleTransientFailure = (errText: string): QuotaSnapshot => {
    consecutiveNetErrors += 1
    if (lastQuotaHttpErr !== errText) {
      rec('error', 'quota.get failed: ' + errText)
      lastQuotaHttpErr = errText
    }
    const snap: QuotaSnapshot = lastGoodSnapshot
      ? {
          ...lastGoodSnapshot,
          ...base,
          ok: false,
          stale: true,
          error: errText,
          effectiveMode: effective(lastGoodSnapshot.remaining, manualMode, thresholds)
        }
      : {
          ok: false,
          stale: false,
          error: errText,
          used: 0,
          limit: 0,
          remaining: 0,
          creditsRemaining: null,
          isFreeTier: false,
          keyUsage: emptyUsage,
          liveRate: emptyLiveRate(defaultCap, resetAt, now),
          liveSpend: emptyLiveSpend(),
          ...base,
          effectiveMode: effective(0, manualMode, thresholds)
        }
    lastSnapshot = snap
    updateStatusBar(orca, snap, statusBarConfig)
    return snap
  }
  try {
    const res = await fetchWithRetry('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${key}` } })
    if (!res.ok) {
      if (res.status >= 500) {
        return handleTransientFailure(`OpenRouter ${res.status}`)
      }
      if (res.status === 401 || res.status === 403) {
        lastGoodSnapshot = null
        consecutiveNetErrors = 0
      }
      const errTag = `OpenRouter /api/v1/key HTTP ${res.status}`
      if (lastQuotaHttpErr !== errTag) {
        rec('error', errTag)
        lastQuotaHttpErr = errTag
      }
      const snap: QuotaSnapshot = { ok: false, stale: false, error: `OpenRouter ${res.status}`, used: 0, limit: 0, remaining: 0, creditsRemaining: null, isFreeTier: false, keyUsage: emptyUsage, liveRate: emptyLiveRate(defaultCap, resetAt, now), liveSpend: emptyLiveSpend(), ...base, effectiveMode: effective(0, manualMode, thresholds) }
      lastSnapshot = snap
      updateStatusBar(orca, snap, statusBarConfig)
      return snap
    }
    if (lastQuotaHttpErr !== null) {
      rec('info', 'OpenRouter /api/v1/key recovered (HTTP 200)')
      lastQuotaHttpErr = null
    }
    const j = await res.json()
    const d = j.data || {}
    const f = d.free_model_daily_requests || {}
    const used = f.used ?? 0
    const limit = f.limit ?? 0
    const remaining = f.remaining ?? 0
    const keyUsage: KeyUsageStats = {
      daily: numOrNull(d.usage_daily),
      weekly: numOrNull(d.usage_weekly),
      monthly: numOrNull(d.usage_monthly),
      total: numOrNull(d.usage),
      limit: numOrNull(d.limit),
      limitRemaining: numOrNull(d.limit_remaining)
    }
    const rpmCap = resolveRpmCap(d)
    const { liveRate, liveSpend } = await recordAndComputeLiveRate(orca, now, used, remaining, limit, resetAt, rpmCap, keyUsage)
    const snap: QuotaSnapshot = {
      ok: true,
      stale: false,
      used,
      limit,
      remaining,
      creditsRemaining: keyUsage.limitRemaining,
      isFreeTier: !!d.is_free_tier,
      keyUsage,
      liveRate,
      liveSpend,
      ...base,
      effectiveMode: effective(remaining, manualMode, thresholds)
    }
    lastGoodSnapshot = snap
    consecutiveNetErrors = 0
    lastSnapshot = snap
    updateStatusBar(orca, snap, statusBarConfig)
    return snap
  } catch (e) {
    return handleTransientFailure(formatNetworkError(e))
  }
}

  orca.panels.handle('quota.get', async () => fetchQuotaSnapshot(orca))

  if (orca.commands && typeof orca.commands.register === 'function') {
    orca.commands.register('open', async () => {
      const cfg = await loadStatusBarConfig(orca)
      if (cfg.clickAction !== 'refresh') {
        openQuotaPanel(orca)
      }
      const data = await fetchQuotaSnapshot(orca)
      try { orca.panels.post('quota.updated', data) } catch { /* ignore */ }
      return formatCommandSummary(data)
    })
    orca.commands.register('refresh', async () => {
      const data = await fetchQuotaSnapshot(orca)
      try { orca.panels.post('quota.updated', data) } catch { /* ignore */ }
      return formatCommandSummary(data)
    })
  }

  // Background 60s polling for the status bar widget (safe in Node tests via deactivate() + unref).
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (!process.env.NODE_TEST_CONTEXT) {
    fetchQuotaSnapshot(orca).catch(() => { /* ignore */ })
    pollTimer = setInterval(() => {
      fetchQuotaSnapshot(orca).then((data) => {
        try { orca.panels.post('quota.updated', data) } catch { /* ignore */ }
      }).catch(() => { /* ignore */ })
    }, 60_000)
    if (typeof (pollTimer as any).unref === 'function') (pollTimer as any).unref()
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null

export function deactivate(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

type QuotaSnapshot = PluginRequests['quota.get']['output']

function fmtCompactRpd(n: number): string {
  if (n >= 1000 && n % 1000 === 0) return `${Math.round(n / 1000)}k`
  if (n >= 10000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}

function fmtResetHm(resetAt: number | null, now: number): string {
  if (!resetAt) return '—'
  const sec = Math.max(0, Math.floor((resetAt - now) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

function fmtUsdCompact(v: number | null | undefined): string {
  if (typeof v !== 'number' || !isFinite(v) || v <= 0) return '$0.00'
  if (v < 0.01) return `$${v.toFixed(4)}`
  return `$${v.toFixed(2)}`
}

export function formatCommandSummary(data: QuotaSnapshot): string {
  const lg = data.lang || 'en'
  if (!data.hasKey) {
    return lg === 'ru'
      ? 'OpenRouter: API-ключ не задан'
      : lg === 'zh'
        ? 'OpenRouter: 未设置 API 密钥'
        : 'OpenRouter: API key not set'
  }
  if (!data.ok) {
    const err = data.error || 'Error'
    return lg === 'ru'
      ? `OpenRouter: ошибка (${err})`
      : lg === 'zh'
        ? `OpenRouter: 错误 (${err})`
        : `OpenRouter: error (${err})`
  }
  const modeLabel = data.effectiveMode === 'turbo' ? 'Turbo' : data.effectiveMode === 'balance' ? 'Balance' : 'Eco'
  if (data.limit > 0) {
    const pct = Math.round((data.remaining / data.limit) * 100)
    return `OpenRouter: ${data.remaining}/${data.limit} RPD (${pct}%) · ${modeLabel}`
  }
  if (data.keyUsage.daily !== null) {
    return `OpenRouter: ${fmtUsdCompact(data.keyUsage.daily)} · ${modeLabel}`
  }
  return `OpenRouter: ${modeLabel}`
}

export function formatStatusBar(
  snapshot: QuotaSnapshot,
  cachedBalance: number | null = latestCachedBalance,
  now = Date.now(),
  config: StatusBarConfig = snapshot.statusBarConfig || DEFAULT_STATUS_BAR_CONFIG
): {
  id: string
  visible: boolean
  text: string
  icon: 'gauge'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  if (!config.visible) {
    return { id: 'quota', visible: false, text: '', icon: 'gauge', tone: 'neutral', tooltip: '' }
  }
  const lg = snapshot.lang || 'en'
  const prefix = config.showPrefix ? 'OR ' : ''
  const isOpenAction = config.clickAction !== 'refresh'
  const clickHint = lg === 'ru'
    ? (isOpenAction ? 'нажмите, чтобы открыть панель и обновить' : 'нажмите для обновления')
    : lg === 'zh'
      ? (isOpenAction ? '点击打开面板并刷新' : '点击刷新')
      : (isOpenAction ? 'click to open panel & refresh' : 'click to refresh')

  if (!snapshot.hasKey) {
    const tooltip = lg === 'ru'
      ? `OpenRouter: API-ключ не задан — ${clickHint}`
      : lg === 'zh'
        ? `OpenRouter: 未设置 API 密钥 — ${clickHint}`
        : `OpenRouter: API key not set — ${clickHint}`
    return { id: 'quota', visible: true, text: `${prefix}—`, icon: 'gauge', tone: 'neutral', tooltip }
  }
  if (!snapshot.ok && !snapshot.stale) {
    const err = snapshot.error || 'Error'
    const tooltip = lg === 'ru'
      ? `OpenRouter: ${err} — ${clickHint}`
      : lg === 'zh'
        ? `OpenRouter: ${err} — ${clickHint}`
        : `OpenRouter: ${err} — ${clickHint}`
    return { id: 'quota', visible: true, text: `${prefix}!`, icon: 'gauge', tone: 'danger', tooltip }
  }

  const tone: 'success' | 'warning' | 'danger' =
    (!snapshot.ok && snapshot.stale) ? 'warning'
      : snapshot.effectiveMode === 'turbo' ? 'success'
        : snapshot.effectiveMode === 'balance' ? 'warning'
          : 'danger'

  const remStr = fmtCompactRpd(snapshot.remaining)
  const limStr = fmtCompactRpd(snapshot.limit)
  const pct = snapshot.limit > 0 ? Math.max(0, Math.min(100, Math.round((snapshot.remaining / snapshot.limit) * 100))) : 0
  const rpm = snapshot.liveRate.rpm
  const paceStr = config.showPace && rpm !== null && rpm > 0 ? ` · ${rpm.toFixed(1)}/m` : ''
  const usdPerHour = snapshot.liveSpend?.usdPerHour ?? null
  const spendPaceStr = config.showPace && usdPerHour !== null && usdPerHour > 0 ? ` · $${usdPerHour.toFixed(2)}/h` : ''
  const dailyStr = fmtUsdCompact(snapshot.keyUsage.daily)
  const balNum = typeof cachedBalance === 'number'
    ? cachedBalance
    : (typeof snapshot.keyUsage.limitRemaining === 'number' ? snapshot.keyUsage.limitRemaining : null)
  const balStr = balNum !== null ? `$${balNum.toFixed(2)}` : '$—'
  const isPaidHeavy = (snapshot.keyUsage.monthly ?? 0) >= 1.0 && snapshot.keyUsage.daily !== null

  let body: string
  switch (config.mode) {
    case 'rpd':
      body = `${remStr}/${limStr}${paceStr}`
      break
    case 'percent':
      body = paceStr
        ? `${pct}%${paceStr}`
        : (snapshot.limit === 0 && spendPaceStr ? `${pct}%${spendPaceStr}` : `${pct}%`)
      break
    case 'bars': {
      const filled = Math.max(0, Math.min(6, Math.round((pct / 100) * 6)))
      body = `${'█'.repeat(filled)}${'░'.repeat(6 - filled)} ${pct}%`
      break
    }
    case 'spend':
      body = `${dailyStr}${spendPaceStr}`
      break
    case 'balance':
      body = config.showPace && snapshot.keyUsage.daily !== null
        ? `${balStr} · ${dailyStr}/d`
        : balStr
      break
    case 'combined':
      body = typeof cachedBalance === 'number'
        ? `${remStr}/${limStr} · $${cachedBalance.toFixed(2)}`
        : `${remStr}/${limStr} · ${dailyStr}`
      break
    case 'auto':
    default:
      if (isPaidHeavy) {
        body = typeof cachedBalance === 'number'
          ? `${dailyStr} · $${cachedBalance.toFixed(2)}`
          : dailyStr
      } else {
        body = `${remStr}/${limStr}${paceStr}`
      }
      break
  }

  const text = `${prefix}${body}`
  const resetStr = fmtResetHm(snapshot.resetAt, now)
  const todaySpend = snapshot.keyUsage.daily !== null ? fmtUsdCompact(snapshot.keyUsage.daily) : '—'
  const rpmPart = rpm !== null && rpm > 0
    ? (lg === 'ru' ? ` · ${rpm.toFixed(1)} запр/мин` : lg === 'zh' ? ` · ${rpm.toFixed(1)} 次/分` : ` · ${rpm.toFixed(1)} req/min`)
    : ''
  const balPart = typeof cachedBalance === 'number'
    ? (lg === 'ru' ? ` · Баланс $${cachedBalance.toFixed(2)}` : lg === 'zh' ? ` · 余额 $${cachedBalance.toFixed(2)}` : ` · Balance $${cachedBalance.toFixed(2)}`)
    : ''

  const stalePart = (!snapshot.ok && snapshot.stale)
    ? (lg === 'ru'
      ? ` · Временный сбой (${snapshot.error || 'Error'}), показаны последние данные`
      : lg === 'zh'
        ? ` · 临时错误 (${snapshot.error || 'Error'})，显示上次数据`
        : ` · Temporary error (${snapshot.error || 'Error'}), showing last reading`)
    : ''

  const tooltip = lg === 'ru'
    ? `OpenRouter: ${snapshot.remaining}/${snapshot.limit} RPD (${pct}%)${rpmPart} · Сброс через ${resetStr} · Сегодня ${todaySpend}${balPart}${stalePart} · ${clickHint}`
    : lg === 'zh'
      ? `OpenRouter: ${snapshot.remaining}/${snapshot.limit} RPD (${pct}%)${rpmPart} · ${resetStr} 后重置 · 今日 ${todaySpend}${balPart}${stalePart} · ${clickHint}`
      : `OpenRouter: ${snapshot.remaining}/${snapshot.limit} RPD left (${pct}%)${rpmPart} · Reset in ${resetStr} · Today ${todaySpend}${balPart}${stalePart} · ${clickHint}`

  return { id: 'quota', visible: true, text, icon: 'gauge', tone, tooltip }
}
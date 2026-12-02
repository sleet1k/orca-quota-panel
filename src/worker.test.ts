// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as main from './worker'
import {
  aggregateAnalytics,
  DEFAULT_STATUS_BAR_CONFIG,
  formatStatusBar,
  installedPluginKey,
  mgmtGetOnly,
  mgmtReadOnlyRequest,
  sanitizeStatusBarConfig
} from './worker'

test('stores thresholds and per-mode config, and reports them back', async () => {
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  process.env.QUOTA_PANEL_KEY_FILE = 'none'
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  try {
    // setThresholds persists to storage and echoes the values.
    assert.deepEqual(await worker.request('quota.setThresholds', { turboAbove: 600, ecoBelow: 120 }), {
      ok: true,
      turboAbove: 600,
      ecoBelow: 120
    })

    // setModeConfig persists one mode's config.
    const cfg = await worker.request('quota.setModeConfig', {
      mode: 'turbo',
      config: { effort: 'xhigh', workers: 3, subagents: false }
    })
    assert.equal(cfg.ok, true)
    assert.deepEqual(cfg.config, { effort: 'xhigh', workers: 3, subagents: false })

    // The stored data survives in host storage.
    const data = host.data().storage as Record<string, unknown>
    assert.deepEqual(data.thresholds, { turboAbove: 600, ecoBelow: 120 })

    assert.deepEqual(worker.refusals, [])
  } finally {
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    await worker.deactivate()
  }
})

test('extracts Tier 1 key usage stats and aggregates Tier 2 analytics with 403/429/cache handling', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  const origFetch = globalThis.fetch
  const origKey = process.env.OPENROUTER_API_KEY
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-test-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  let fetchCalls = 0
  let mode: 'ok' | '401' | '403' | '429' | 'credits403' = 'ok'
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-regular'

  globalThis.fetch = (async (url: string | URL) => {
    fetchCalls += 1
    const u = String(url)
    if (u.endsWith('/api/v1/key')) {
      return new Response(JSON.stringify({
        data: {
          free_model_daily_requests: { used: 120, limit: 1000, remaining: 880 },
          usage_daily: 0.42,
          usage_weekly: 2.15,
          usage_monthly: 8.9,
          usage: 24.5,
          limit: 50,
          limit_remaining: 25.5,
          is_free_tier: false
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (mode === '401') {
      return new Response('Unauthorized', { status: 401 })
    }
    if (mode === '403') {
      return new Response('Forbidden', { status: 403 })
    }
    if (mode === '429') {
      return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '45' } })
    }
    if (u.endsWith('/api/v1/credits')) {
      if (mode === 'credits403') {
        return new Response('Forbidden', { status: 403 })
      }
      return new Response(JSON.stringify({ data: { total_credits: 30, total_usage: 12.25 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (u.endsWith('/api/v1/activity')) {
      return new Response(JSON.stringify({
        data: [
          { date: '2026-11-26', model: 'anthropic/claude-3.5-sonnet', provider_name: 'Anthropic', usage: 1.5, requests: 10, prompt_tokens: 4000, completion_tokens: 1000, cached_tokens: 1000 },
          { date: '2026-11-27', model: 'openai/gpt-4o-mini', provider_name: 'OpenAI', usage: 0.25, requests: 40, prompt_tokens: 12000, completion_tokens: 3000, cached_tokens: 6000 },
          { date: '2026-11-27', model: 'anthropic/claude-3.5-sonnet', provider_name: 'Anthropic', usage: 2.0, requests: 15, prompt_tokens: 6000, completion_tokens: 2000, reasoning_tokens: 500 }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  try {
    const q = await worker.request('quota.get', {})
    assert.equal(q.ok, true)
    assert.equal(q.remaining, 880)
    assert.deepEqual(q.keyUsage, {
      daily: 0.42,
      weekly: 2.15,
      monthly: 8.9,
      total: 24.5,
      limit: 50,
      limitRemaining: 25.5
    })

    // Without management key, getAnalytics returns no-key.
    const noMgmt = await worker.request('quota.getAnalytics', {})
    assert.equal(noMgmt.ok, false)
    assert.equal(noMgmt.status, 'no-key')

    // Save management key and fetch analytics.
    const setM = await worker.request('quota.setManagementKey', { key: 'sk-or-v1-mgmt-test' })
    assert.equal(setM.ok, true)
    assert.equal(setM.hasMgmtKey, true)

    const an1 = await worker.request('quota.getAnalytics', {})
    assert.equal(an1.ok, true)
    assert.equal(an1.status, 'ok')
    assert.equal(an1.cached, false)
    assert.equal(an1.data?.balance, 17.75)
    assert.equal(an1.data?.spend30d, 3.75)
    assert.equal(an1.data?.totalRequests, 65)
    assert.equal(an1.data?.activeDays, 2)
    assert.equal(an1.data?.avgRequestsPerActiveDay, 33)
    assert.equal(an1.data?.peakDay?.date, '2026-11-27')
    assert.equal(an1.data?.peakDay?.requests, 55)
    assert.equal(an1.data?.totalTokens, 28000)
    assert.equal(an1.data?.promptTokens, 22000)
    assert.equal(an1.data?.completionTokens, 6000)
    assert.equal(an1.data?.cachedTokens, 7000)
    assert.equal(an1.data?.reasoningTokens, 500)
    assert.equal(an1.data?.cacheHitPct, 31.8)
    // Request-first sorting: gpt-4o-mini (40 req) ranks #1 ahead of claude-3.5-sonnet (25 req).
    assert.equal(an1.data?.topModels[0].model, 'openai/gpt-4o-mini')
    assert.equal(an1.data?.topModels[0].requests, 40)
    assert.equal(an1.data?.topModels[1].model, 'anthropic/claude-3.5-sonnet')
    assert.equal(an1.data?.topModels[1].spend, 3.5)
    assert.equal(an1.data?.topProviders.length, 2)
    assert.equal(an1.data?.topProviders[0].provider, 'OpenAI')
    assert.equal(an1.data?.dailySeries.length, 2)
    assert.equal(an1.data?.dailySeries[1].tokens, 23000)

    // Second call hits cache without extra fetches.
    const callsBeforeCache = fetchCalls
    const anCached = await worker.request('quota.getAnalytics', {})
    assert.equal(anCached.cached, true)
    assert.equal(fetchCalls, callsBeforeCache)

    // 401 handling.
    mode = '401'
    const an401 = await worker.request('quota.getAnalytics', { force: true })
    assert.equal(an401.ok, false)
    assert.equal(an401.status, 'unauthorized')

    // 403 handling.
    mode = '403'
    const an403 = await worker.request('quota.getAnalytics', { force: true })
    assert.equal(an403.ok, false)
    assert.equal(an403.status, 'forbidden')

    // Graceful fallback when credits endpoint fails (403) but activity succeeds.
    mode = 'credits403'
    const anPartial = await worker.request('quota.getAnalytics', { force: true })
    assert.equal(anPartial.ok, true)
    assert.equal(anPartial.status, 'ok')
    assert.equal(anPartial.data?.balance, null)
    assert.equal(anPartial.data?.spend30d, 3.75)
    assert.equal(anPartial.data?.totalRequests, 65)

    // 429 handling with Retry-After.
    mode = '429'
    const an429 = await worker.request('quota.getAnalytics', { force: true })
    assert.equal(an429.ok, false)
    assert.equal(an429.status, 'rate-limited')
    assert.equal(an429.retryAfterSec, 45)

    // Clear management key.
    const clr = await worker.request('quota.clearManagementKey', {})
    assert.equal(clr.ok, true)
    assert.equal(clr.hasMgmtKey, false)

    // Skill status reports Orca bots + OpenCode targets.
    const st = await worker.request('quota.getSkillStatus', {})
    assert.equal(st.ok, true)
    assert.equal(st.targets.some((t) => t.kind === 'opencode'), true)
  } finally {
    globalThis.fetch = origFetch
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    rmSync(tmpDir, { recursive: true, force: true })
    await worker.deactivate()
  }
})

test('mgmtGetOnly enforces strict GET-only allowlist without calling fetch for blocked URLs', async () => {
  let called = 0
  const calls: { url: string; method?: string }[] = []
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    called += 1
    calls.push({ url: String(url), method: init?.method })
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  }) as typeof fetch

  for (const bad of [
    'https://openrouter.ai/api/v1/keys',
    'https://openrouter.ai/api/v1/workspaces',
    'https://openrouter.ai/api/v1/key',
    'https://evil.example.com/api/v1/credits',
    'http://openrouter.ai/api/v1/credits'
  ]) {
    let threw = false
    try {
      await mgmtGetOnly(bad, 'sk-mgmt', mockFetch)
    } catch {
      threw = true
    }
    assert.equal(threw, true, `expected mgmtGetOnly to reject ${bad}`)
  }
  assert.equal(called, 0)

  await mgmtGetOnly('https://openrouter.ai/api/v1/credits', 'sk-mgmt', mockFetch)
  await mgmtGetOnly('https://openrouter.ai/api/v1/activity', 'sk-mgmt', mockFetch)
  assert.equal(called, 2)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[1].method, 'GET')
})

test('liveRate records rolling samples, computes RPM/RPH/ETA, and resets on used decrease', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  const origFetch = globalThis.fetch
  const origNow = Date.now
  const origKey = process.env.OPENROUTER_API_KEY
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-free'
  process.env.QUOTA_PANEL_KEY_FILE = 'none'

  let nowMs = Date.UTC(2026, 10, 30, 12, 0, 0)
  Date.now = () => nowMs
  let used = 100
  let remaining = 900

  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({
      data: {
        free_model_daily_requests: { used, limit: 1000, remaining },
        is_free_tier: true
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const r1 = await worker.request('quota.get', {})
    assert.equal(r1.ok, true)
    assert.equal(r1.liveRate.rpm, null)
    assert.equal(r1.liveRate.samplesCount, 1)
    assert.equal(r1.liveRate.safeRph > 0, true)

    // Advance 2 minutes and burn 8 requests -> 4.0 RPM, 240 RPH, ETA ~3.75h (< 12h until reset).
    nowMs += 2 * 60_000
    used = 108
    remaining = 892
    const r2 = await worker.request('quota.get', {})
    assert.equal(r2.liveRate.rpm, 4)
    assert.equal(r2.liveRate.rph, 240)
    assert.equal(r2.liveRate.rpmPeak, 4)
    assert.equal(r2.liveRate.samplesCount, 2)
    assert.equal(typeof r2.liveRate.etaEmptySec, 'number')

    // Used decreases (e.g., reset) -> buffer resets cleanly.
    nowMs += 60_000
    used = 5
    remaining = 995
    const r3 = await worker.request('quota.get', {})
    assert.equal(r3.liveRate.samplesCount, 1)
    assert.equal(r3.liveRate.rpm, null)
  } finally {
    Date.now = origNow
    globalThis.fetch = origFetch
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    await worker.deactivate()
  }
})

test('aggregateAnalytics ranks free $0.00 models #1 by requests', () => {
  const res = aggregateAnalytics(
    { data: { total_credits: 10.9, total_usage: 0.0037 } },
    {
      data: [
        { date: '2026-11-28', model: 'anthropic/claude-3.5-sonnet', provider_name: 'Anthropic', usage: 0.0027, requests: 6, prompt_tokens: 1000, completion_tokens: 200 },
        { date: '2026-11-28', model: 'baidu/ernie-5.5-flash-preview:free', provider_name: 'Baidu', usage: 0, requests: 2400, prompt_tokens: 300000000, completion_tokens: 90000000, cached_tokens: 150000000 }
      ]
    },
    Date.UTC(2026, 10, 28, 12, 0, 0)
  )
  assert.equal(res.topModels[0].model, 'baidu/ernie-5.5-flash-preview:free')
  assert.equal(res.topModels[0].spend, 0)
  assert.equal(res.topModels[0].requests, 2400)
  assert.equal(res.topProviders[0].provider, 'Baidu')
  assert.equal(res.cacheHitPct, 50)
})

test('liveSpend computes usdPerHour, weekAvgPerDay, keyLimitPctRemaining, and keyLimitRunwayDays', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  const origFetch = globalThis.fetch
  const origNow = Date.now
  const origKey = process.env.OPENROUTER_API_KEY
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-paid'
  process.env.QUOTA_PANEL_KEY_FILE = 'none'

  // 2026-12-02 is Wednesday (UTC day 3 -> elapsedDaysInWeek = 3)
  let nowMs = Date.UTC(2026, 11, 2, 10, 0, 0)
  Date.now = () => nowMs
  let usageDaily = 1.5
  let limit: number | null = 50
  let limitRemaining: number | null = 25

  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({
      data: {
        free_model_daily_requests: { used: 0, limit: 1000, remaining: 1000 },
        usage_daily: usageDaily,
        usage_weekly: 9.0,
        usage_monthly: 24.0,
        usage: 120.0,
        limit,
        limit_remaining: limitRemaining,
        is_free_tier: false
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const r1 = await worker.request('quota.get', {})
    assert.equal(r1.ok, true)
    assert.equal(r1.liveSpend.usdPerHour, null)
    assert.equal(r1.liveSpend.weekAvgPerDay, 3) // 9.0 / 3 = 3.0
    assert.equal(r1.liveSpend.keyLimitPctRemaining, 50) // 25 / 50 * 100
    assert.equal(r1.liveSpend.keyLimitRunwayDays, 8.3) // 25 / max(1.5, 3) = 8.333 -> 8.3

    // Advance 3 minutes and spend +0.15 USD -> $3.00/h
    nowMs += 3 * 60_000
    usageDaily = 1.65
    const r2 = await worker.request('quota.get', {})
    assert.equal(r2.liveSpend.usdPerHour, 3)

    // Advance 2 minutes with no spend -> rolling 5-min window still averages $1.80/h
    nowMs += 2 * 60_000
    const r3 = await worker.request('quota.get', {})
    assert.equal(r3.liveSpend.usdPerHour, 1.8)

    // Advance 16 minutes (past 15-min window) with no spend -> idle 0 USD/h
    nowMs += 16 * 60_000
    const r4 = await worker.request('quota.get', {})
    assert.equal(r4.liveSpend.usdPerHour, 0)

    // No key limit -> null pct & runway
    nowMs += 60_000
    limit = null
    limitRemaining = null
    const r5 = await worker.request('quota.get', {})
    assert.equal(r5.liveSpend.keyLimitPctRemaining, null)
    assert.equal(r5.liveSpend.keyLimitRunwayDays, null)
  } finally {
    Date.now = origNow
    globalThis.fetch = origFetch
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    await worker.deactivate()
  }
})

test('aggregateAnalytics computes paid cost efficiency, runwayDays, spendSharePct, and tokenSharePct', () => {
  const res = aggregateAnalytics(
    { data: { total_credits: 50, total_usage: 20 } }, // balance = 30
    {
      data: [
        { date: '2026-11-28', model: 'anthropic/claude-3.5-sonnet', provider_name: 'Anthropic', usage: 4.5, requests: 100, prompt_tokens: 700000, completion_tokens: 300000 },
        { date: '2026-11-29', model: 'openai/gpt-4o', provider_name: 'OpenAI', usage: 1.5, requests: 200, prompt_tokens: 800000, completion_tokens: 200000 }
      ]
    },
    Date.UTC(2026, 10, 29, 12, 0, 0)
  )
  // spend30d = 6.0, activeDays = 2 -> avgSpendPerActiveDay = 3.0 -> runwayDays = 30 / 3 = 10
  assert.equal(res.spend30d, 6)
  assert.equal(res.avgSpendPerActiveDay, 3)
  assert.equal(res.avgCostPerReq, 0.02) // 6 / 300
  assert.equal(res.avgCostPer1MTokens, 3) // (6 / 2_000_000) * 1_000_000 = 3
  assert.equal(res.runwayDays, 10)
  // topModels[0] is gpt-4o (200 req), topModels[1] is claude-3.5-sonnet (100 req)
  assert.equal(res.topModels[0].spendSharePct, 25) // 1.5 / 6 = 25%
  assert.equal(res.topModels[0].tokenSharePct, 50) // 1M / 2M = 50%
  assert.equal(res.topModels[1].spendSharePct, 75) // 4.5 / 6 = 75%
  assert.equal(res.topModels[1].tokenSharePct, 50)
  assert.equal(res.topProviders[0].spendSharePct, 25)
  assert.equal(res.topProviders[1].spendSharePct, 75)
})

test('mgmtReadOnlyRequest enforces strict read-only allowlist without calling fetch for blocked URLs/methods', async () => {
  let called = 0
  const calls: { url: string; method?: string }[] = []
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    called += 1
    calls.push({ url: String(url), method: init?.method })
    return new Response(JSON.stringify({ data: {} }), { status: 200 })
  }) as typeof fetch

  for (const [method, badUrl] of [
    ['GET', 'https://openrouter.ai/api/v1/keys'],
    ['GET', 'https://openrouter.ai/api/v1/workspaces'],
    ['POST', 'https://openrouter.ai/api/v1/credits'],
    ['POST', 'https://openrouter.ai/api/v1/keys'],
    ['DELETE', 'https://openrouter.ai/api/v1/analytics/query'],
    ['PATCH', 'https://openrouter.ai/api/v1/credits'],
    ['PUT', 'https://openrouter.ai/api/v1/activity']
  ] as const) {
    let threw = false
    try {
      await mgmtReadOnlyRequest(badUrl, 'sk-mgmt', { method, fetchImpl: mockFetch })
    } catch {
      threw = true
    }
    assert.equal(threw, true, `expected mgmtReadOnlyRequest to reject ${method} ${badUrl}`)
  }
  assert.equal(called, 0)

  await mgmtReadOnlyRequest('https://openrouter.ai/api/v1/credits', 'sk-mgmt', { method: 'GET', fetchImpl: mockFetch })
  await mgmtReadOnlyRequest('https://openrouter.ai/api/v1/activity', 'sk-mgmt', { method: 'GET', fetchImpl: mockFetch })
  await mgmtReadOnlyRequest('https://openrouter.ai/api/v1/analytics/meta', 'sk-mgmt', { method: 'GET', fetchImpl: mockFetch })
  await mgmtReadOnlyRequest('https://openrouter.ai/api/v1/analytics/query', 'sk-mgmt', { method: 'POST', body: { granularity: 'hour' }, fetchImpl: mockFetch })
  assert.equal(called, 4)
  assert.equal(calls[2].method, 'GET')
  assert.equal(calls[3].method, 'POST')
})

test('time-range analytics queries /analytics/query and gracefully falls back to /activity on 404/5xx', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-range-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  let queryMode: 'ok' | '404' = 'ok'
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/api/v1/credits')) {
      return new Response(JSON.stringify({ data: { total_credits: 50, total_usage: 10 } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/analytics/meta')) {
      return new Response(JSON.stringify({
        data: {
          metrics: ['request_count', 'total_cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens'],
          dimensions: ['model', 'provider', 'timestamp']
        }
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/analytics/query')) {
      if (queryMode === '404') return new Response('Not Found', { status: 404 })
      const body = JSON.parse(String(init?.body || '{}'))
      if (Array.isArray(body.dimensions) && body.dimensions.includes('model')) {
        return new Response(JSON.stringify({
          data: {
            rows: [
              {
                dimensions: { model: 'openai/gpt-4o-mini', provider: 'OpenAI' },
                metrics: { request_count: 120, total_cost: 0.45, prompt_tokens: 10000, completion_tokens: 2000, cached_tokens: 2000 }
              }
            ]
          }
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        data: {
          rows: [
            { dimensions: { timestamp: '2026-12-02T14:00:00Z' }, metrics: { request_count: 50, total_cost: 0.2, prompt_tokens: 4000, completion_tokens: 800 } },
            { dimensions: { timestamp: '2026-12-02T15:00:00Z' }, metrics: { request_count: 70, total_cost: 0.25, prompt_tokens: 6000, completion_tokens: 1200 } }
          ]
        }
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/activity')) {
      return new Response(JSON.stringify({
        data: [
          { date: '2026-11-20', model: 'anthropic/claude-3.5-sonnet', provider_name: 'Anthropic', usage: 2.0, requests: 20, prompt_tokens: 5000, completion_tokens: 1000 },
          { date: '2026-12-02', model: 'openai/gpt-4o-mini', provider_name: 'OpenAI', usage: 0.5, requests: 30, prompt_tokens: 3000, completion_tokens: 500 }
        ]
      }), { status: 200 })
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  try {
    await worker.request('quota.setManagementKey', { key: 'sk-or-v1-mgmt-range' })
    const r24 = await worker.request('quota.getAnalytics', { range: '24h' })
    assert.equal(r24.ok, true)
    assert.equal(r24.data?.range, '24h')
    assert.equal(r24.data?.granularity, 'hour')
    assert.equal(r24.data?.source, 'analytics-api')
    assert.equal(r24.data?.totalRequests, 120)
    assert.equal(r24.data?.dailySeries.length, 2)

    const r30m = await worker.request('quota.getAnalytics', { range: '30m' })
    assert.equal(r30m.ok, true)
    assert.equal(r30m.data?.range, '30m')
    assert.equal(r30m.data?.granularity, 'minute')

    // Fallback to /activity when /analytics/query returns 404
    queryMode = '404'
    const rFb = await worker.request('quota.getAnalytics', { range: '24h', force: true })
    assert.equal(rFb.ok, true)
    assert.equal(rFb.data?.source, 'activity-fallback')
    // Filtered to latest UTC day (2026-12-02), excluding 2026-11-20
    assert.equal(rFb.data?.totalRequests, 30)
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    rmSync(tmpDir, { recursive: true, force: true })
    await worker.deactivate()
  }
})

test('encrypted vault persists keys & PIN across fresh storage, and revealManagementKey verifies PIN', async () => {
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const origMgmt = process.env.OPENROUTER_MANAGEMENT_KEY
  delete process.env.OPENROUTER_API_KEY
  delete process.env.OPENROUTER_MANAGEMENT_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-vault-'))
  const vaultPath = join(tmpDir, 'vault.enc')
  const keyFilePath = join(tmpDir, 'key.txt')
  process.env.QUOTA_PANEL_VAULT_PATH = vaultPath
  process.env.QUOTA_PANEL_KEY_FILE = keyFilePath

  try {
    // Install #1 saves keys + PIN
    const host1 = mockHost({ storage: {} })
    const w1 = await mountWorker(main, { host: host1 })
    await w1.request('quota.setKey', { key: 'sk-or-v1-regular-secret', pin: '1234' })
    await w1.request('quota.setManagementKey', { key: 'sk-or-v1-mgmt-secret' })
    assert.equal(existsSync(vaultPath), true)
    assert.equal(existsSync(keyFilePath), true)
    assert.equal(readFileSync(keyFilePath, 'utf-8').trim(), 'sk-or-v1-regular-secret')
    // Vault file must NEVER contain plaintext keys
    const rawVault = readFileSync(vaultPath, 'utf-8')
    assert.equal(rawVault.includes('sk-or-v1-regular-secret'), false)
    assert.equal(rawVault.includes('sk-or-v1-mgmt-secret'), false)
    await w1.deactivate()

    // Install #2 with empty storage re-hydrates keys + PIN from vault.enc
    const host2 = mockHost({ storage: {} })
    const w2 = await mountWorker(main, { host: host2 })
    const hp = await w2.request('quota.hasPin', {})
    assert.equal(hp.hasPin, true)

    const bad = await w2.request('quota.revealManagementKey', { pin: '0000' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error, 'bad-pin')

    const goodMgmt = await w2.request('quota.revealManagementKey', { pin: '1234' })
    assert.equal(goodMgmt.ok, true)
    assert.equal(goodMgmt.key, 'sk-or-v1-mgmt-secret')

    const goodReg = await w2.request('quota.revealKey', { pin: '1234' })
    assert.equal(goodReg.ok, true)
    assert.equal(goodReg.key, 'sk-or-v1-regular-secret')

    // Clearing management key removes it from both storage and vault
    await w2.request('quota.clearManagementKey', {})
    const afterClr = await w2.request('quota.revealManagementKey', { pin: '1234' })
    assert.equal(afterClr.ok, false)
    assert.equal(afterClr.error, 'no-key')
    await w2.deactivate()
  } finally {
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    if (origMgmt === undefined) delete process.env.OPENROUTER_MANAGEMENT_KEY
    else process.env.OPENROUTER_MANAGEMENT_KEY = origMgmt
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('formatStatusBar formats free/paid/unconfigured states and refresh command updates status bar & posts quota.updated', async () => {
  const baseSnap: any = {
    ok: true,
    used: 100,
    limit: 1000,
    remaining: 900,
    creditsRemaining: null,
    isFreeTier: true,
    resetAt: Date.UTC(2026, 11, 3, 0, 0, 0),
    updatedAt: Date.UTC(2026, 11, 2, 10, 0, 0),
    manualMode: 'auto',
    effectiveMode: 'turbo',
    turboAbove: 400,
    ecoBelow: 150,
    hasKey: true,
    keyFromTxt: false,
    hasMgmtKey: false,
    keyUsage: { daily: 0, weekly: 0, monthly: 0, total: 0, limit: null, limitRemaining: null },
    liveRate: { rpm: 4.2, rps: 0.07, rpmPeak: 4.2, rpmCap: 20, rph: 252, safeRph: 60, etaEmptySec: null, samplesCount: 2 },
    liveSpend: { usdPerHour: 0, weekAvgPerDay: 0, keyLimitPctRemaining: null, keyLimitRunwayDays: null },
    modeConfigs: { turbo: { effort: 'high', workers: 4, subagents: true }, balance: { effort: 'medium', workers: 2, subagents: true }, eco: { effort: 'low', workers: 1, subagents: false } },
    lang: 'en'
  }

  const sbFree = formatStatusBar(baseSnap, null, Date.UTC(2026, 11, 2, 10, 0, 0))
  assert.equal(sbFree.text, 'OR 900/1k · 4.2/m')
  assert.equal(sbFree.tone, 'success')
  assert.equal(sbFree.tooltip.includes('900/1000 RPD'), true)

  const sbPaid = formatStatusBar({
    ...baseSnap,
    effectiveMode: 'balance',
    keyUsage: { daily: 1.42, weekly: 5, monthly: 12, total: 50, limit: null, limitRemaining: null }
  }, 42.6, Date.UTC(2026, 11, 2, 10, 0, 0))
  assert.equal(sbPaid.text, 'OR $1.42 · $42.60')
  assert.equal(sbPaid.tone, 'warning')

  const sbNoKey = formatStatusBar({ ...baseSnap, ok: false, hasKey: false })
  assert.equal(sbNoKey.text, 'OR —')
  assert.equal(sbNoKey.tone, 'neutral')

  // Test refresh command execution
  const origFetch = globalThis.fetch
  const origKey = process.env.OPENROUTER_API_KEY
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-cmd-test'
  process.env.QUOTA_PANEL_KEY_FILE = 'none'
  globalThis.fetch = (async () => new Response(JSON.stringify({
    data: { free_model_daily_requests: { used: 100, limit: 1000, remaining: 900 }, is_free_tier: true }
  }), { status: 200 })) as typeof fetch

  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  try {
    await worker.command('refresh')
    assert.equal(worker.posts.some((p) => p.event === 'quota.updated'), true)
  } finally {
    globalThis.fetch = origFetch
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    await worker.deactivate()
  }
})

test('quota.get deduplicates repeated HTTP 401 errors and logs recovery once on HTTP 200', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-http-logs-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-http-log-test'

  let status = 401
  globalThis.fetch = (async () => {
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status })
    }
    return new Response(JSON.stringify({
      data: { free_model_daily_requests: { used: 10, limit: 1000, remaining: 990 }, is_free_tier: true }
    }), { status: 200 })
  }) as typeof fetch

  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('quota.clearLogs', {})

    const r1 = await worker.request('quota.get', {})
    const r2 = await worker.request('quota.get', {})
    assert.equal(r1.ok, false)
    assert.equal(r2.ok, false)

    const logsAfter401 = await worker.request('quota.getLogs', {})
    const errCount = logsAfter401.lines.filter((l: any) => l.line === 'OpenRouter /api/v1/key HTTP 401').length
    assert.equal(errCount, 1)

    status = 200
    const r3 = await worker.request('quota.get', {})
    const r4 = await worker.request('quota.get', {})
    assert.equal(r3.ok, true)
    assert.equal(r4.ok, true)

    const logsAfter200 = await worker.request('quota.getLogs', {})
    const recCount = logsAfter200.lines.filter((l: any) => l.line === 'OpenRouter /api/v1/key recovered (HTTP 200)').length
    assert.equal(recCount, 1)
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    await worker.deactivate()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('formatStatusBar supports all 7 modes, showPrefix, showPace, visible:false, and EN/RU/ZH tooltips', () => {
  const baseSnap: any = {
    ok: true,
    used: 100,
    limit: 1000,
    remaining: 900,
    creditsRemaining: null,
    isFreeTier: true,
    resetAt: Date.UTC(2026, 11, 3, 0, 0, 0),
    updatedAt: Date.UTC(2026, 11, 2, 10, 0, 0),
    manualMode: 'auto',
    effectiveMode: 'turbo',
    turboAbove: 400,
    ecoBelow: 150,
    hasKey: true,
    keyFromTxt: false,
    hasMgmtKey: false,
    keyUsage: { daily: 1.25, weekly: 3.5, monthly: 0.5, total: 10, limit: 50, limitRemaining: 40 },
    liveRate: { rpm: 3.5, rps: 0.058, rpmPeak: 5, rpmCap: 20, rph: 210, safeRph: 60, etaEmptySec: null, samplesCount: 2 },
    liveSpend: { usdPerHour: 0.25, weekAvgPerDay: 0.5, keyLimitPctRemaining: 80, keyLimitRunwayDays: 80 },
    modeConfigs: { turbo: { effort: 'high', workers: 4, subagents: true }, balance: { effort: 'medium', workers: 2, subagents: true }, eco: { effort: 'low', workers: 1, subagents: false } },
    statusBarConfig: DEFAULT_STATUS_BAR_CONFIG,
    lang: 'en'
  }
  const now = Date.UTC(2026, 11, 2, 10, 0, 0)

  // hidden
  const hidden = formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, visible: false })
  assert.equal(hidden.visible, false)
  assert.equal(hidden.text, '')

  // auto (free-heavy)
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'auto' }).text, 'OR 900/1k · 3.5/m')
  // rpd without prefix/pace
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'rpd', showPrefix: false, showPace: false }).text, '900/1k')
  // percent
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'percent' }).text, 'OR 90% · 3.5/m')
  assert.equal(formatStatusBar({ ...baseSnap, limit: 0, liveRate: { ...baseSnap.liveRate, rpm: 0 } }, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'percent' }).text, 'OR 0% · $0.25/h')
  // bars
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'bars' }).text, 'OR █████░ 90%')
  // spend
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'spend' }).text, 'OR $1.25 · $0.25/h')
  assert.equal(formatStatusBar({ ...baseSnap, keyUsage: { ...baseSnap.keyUsage, daily: 0.0042 } }, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'spend', showPace: false }).text, 'OR $0.0042')
  // balance
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'balance' }).text, 'OR $12.50 · $1.25/d')
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'balance', showPace: false }).text, 'OR $12.50')
  assert.equal(formatStatusBar(baseSnap, null, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'balance', showPace: false }).text, 'OR $40.00')
  // combined
  assert.equal(formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'combined' }).text, 'OR 900/1k · $12.50')
  assert.equal(formatStatusBar(baseSnap, null, now, { ...DEFAULT_STATUS_BAR_CONFIG, mode: 'combined' }).text, 'OR 900/1k · $1.25')

  // unconfigured / error respect showPrefix
  assert.equal(formatStatusBar({ ...baseSnap, hasKey: false, ok: false }, null, now, { ...DEFAULT_STATUS_BAR_CONFIG, showPrefix: false }).text, '—')
  assert.equal(formatStatusBar({ ...baseSnap, ok: false, error: 'HTTP 500' }, null, now, { ...DEFAULT_STATUS_BAR_CONFIG, showPrefix: false }).text, '!')

  // Localized tooltips & clickAction
  const tipEnOpen = formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, clickAction: 'open' }).tooltip
  const tipEnRefresh = formatStatusBar(baseSnap, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, clickAction: 'refresh' }).tooltip
  assert.equal(tipEnOpen.includes('click to open panel & refresh'), true)
  assert.equal(tipEnRefresh.includes('click to refresh'), true)
  assert.equal(tipEnOpen.includes('Balance $12.50'), true)

  const tipRuOpen = formatStatusBar({ ...baseSnap, lang: 'ru' }, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, clickAction: 'open' }).tooltip
  const tipRuRefresh = formatStatusBar({ ...baseSnap, lang: 'ru' }, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, clickAction: 'refresh' }).tooltip
  assert.equal(tipRuOpen.includes('нажмите, чтобы открыть панель и обновить'), true)
  assert.equal(tipRuRefresh.includes('нажмите для обновления'), true)

  const tipZhOpen = formatStatusBar({ ...baseSnap, lang: 'zh' }, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, clickAction: 'open' }).tooltip
  const tipZhRefresh = formatStatusBar({ ...baseSnap, lang: 'zh' }, 12.5, now, { ...DEFAULT_STATUS_BAR_CONFIG, clickAction: 'refresh' }).tooltip
  assert.equal(tipZhOpen.includes('点击打开面板并刷新'), true)
  assert.equal(tipZhRefresh.includes('点击刷新'), true)
})

test('quota.setStatusBarConfig persists, sanitizes, updates status bar immediately, and broadcasts quota.updated', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-sb-cfg-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-sb-test'

  globalThis.fetch = (async () => new Response(JSON.stringify({
    data: { free_model_daily_requests: { used: 100, limit: 1000, remaining: 900 }, is_free_tier: true }
  }), { status: 200 })) as typeof fetch

  const host = mockHost({
    storage: {
      analyticsCacheByRange: {
        '7d': { v: 2, fetchedAt: 100, data: { balance: 11.11 } },
        '30d': { v: 2, fetchedAt: 200, data: { balance: 24.5 } }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    // Allow async hydration microtask from activate() to settle
    await new Promise((r) => setTimeout(r, 10))

    const snap = await worker.request('quota.get', {})
    assert.equal(snap.cachedBalance, 24.5)
    assert.deepEqual(snap.statusBarConfig, DEFAULT_STATUS_BAR_CONFIG)

    const sanitized = sanitizeStatusBarConfig({ mode: 'invalid-mode', clickAction: 'bogus', visible: 'nope', showPrefix: false })
    assert.deepEqual(sanitized, { visible: true, mode: 'auto', showPace: true, showPrefix: false, clickAction: 'open' })

    const beforePosts = worker.posts.length
    const res = await worker.request('quota.setStatusBarConfig', {
      config: { mode: 'combined', showPrefix: false, clickAction: 'refresh' }
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.config, {
      visible: true,
      mode: 'combined',
      showPace: true,
      showPrefix: false,
      clickAction: 'refresh'
    })
    assert.deepEqual((host.data().storage as Record<string, unknown>).statusBarConfig, res.config)
    const statusCalls = host.callsOf('statusBar.update') as any[]
    assert.equal(statusCalls.length >= 2, true)
    assert.equal(statusCalls[statusCalls.length - 1].text, '900/1k · $24.50')
    assert.equal(worker.posts.length > beforePosts, true)
    assert.equal(worker.posts[worker.posts.length - 1].event, 'quota.updated')
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('installedPluginKey parses plugin key from URL and falls back to local.quota-panel', () => {
  assert.equal(
    installedPluginKey('file:///C:/Users/demo/.orca/plugins/sleet1k.quota-panel/src/worker.ts'),
    'sleet1k.quota-panel'
  )
  assert.equal(
    installedPluginKey('file:///C:/Users/demo/orca/workspaces/quota-panel/src/worker.ts'),
    'local.quota-panel'
  )
})

test('open and refresh commands return clean 1-line localized summaries', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-cmd-summary-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-cmd-summary'

  globalThis.fetch = (async () => new Response(JSON.stringify({
    data: { free_model_daily_requests: { used: 100, limit: 1000, remaining: 900 }, is_free_tier: true }
  }), { status: 200 })) as typeof fetch

  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  try {
    const openOut = await worker.command('open')
    const refreshOut = await worker.command('refresh')
    assert.equal(openOut, 'OpenRouter: 900/1000 RPD (90%) · Turbo')
    assert.equal(refreshOut, 'OpenRouter: 900/1000 RPD (90%) · Turbo')
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('live OpenRouter /analytics/meta and /analytics/query { data: { data: [...] } } parsing for 30d and 30m', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-live-shape-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  const seenBodies: any[] = []
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/api/v1/credits')) {
      return new Response(JSON.stringify({ data: { total_credits: 20, total_usage: 5 } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/analytics/meta')) {
      return new Response(JSON.stringify({
        data: {
          metrics: [
            { name: 'request_count' },
            { name: 'total_usage' },
            { name: 'tokens_total' },
            { name: 'tokens_prompt' },
            { name: 'tokens_completion' },
            { name: 'reasoning_tokens' },
            { name: 'cached_tokens' }
          ],
          dimensions: [{ name: 'model' }, { name: 'provider' }],
          granularities: ['minute', 'hour', 'day']
        }
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/analytics/query')) {
      const body = JSON.parse(String(init?.body || '{}'))
      seenBodies.push(body)
      const isBreakdown = Array.isArray(body.dimensions) && body.dimensions.includes('model')
      if (body.granularity === 'day') {
        if (isBreakdown) {
          return new Response(JSON.stringify({
            data: {
              data: [
                {
                  created_at__day: '2026-12-01',
                  model: 'anthropic/claude-3.5-sonnet',
                  provider: 'Anthropic',
                  request_count: 10,
                  total_usage: 0.5,
                  tokens_prompt: 1000,
                  tokens_completion: 500,
                  cached_tokens: null,
                  reasoning_tokens: null
                },
                {
                  created_at__day: '2026-12-02',
                  model: 'openai/gpt-4o-mini',
                  provider: 'OpenAI',
                  request_count: 20,
                  total_usage: 0.1,
                  tokens_prompt: 2000,
                  tokens_completion: 1000,
                  cached_tokens: 500,
                  reasoning_tokens: 100
                }
              ],
              metadata: { query_time_ms: 12, row_count: 2, truncated: false }
            }
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: {
            data: [
              { date__day: '2026-12-01', request_count: 10, total_usage: 0.5, tokens_prompt: 1000, tokens_completion: 500, cached_tokens: null, reasoning_tokens: null },
              { date__day: '2026-12-02', request_count: 20, total_usage: 0.1, tokens_prompt: 2000, tokens_completion: 1000, cached_tokens: 500, reasoning_tokens: 100 }
            ],
            metadata: { query_time_ms: 8, row_count: 2, truncated: false }
          }
        }), { status: 200 })
      }
      if (body.granularity === 'minute') {
        if (isBreakdown) {
          return new Response(JSON.stringify({
            data: {
              data: [
                {
                  created_at__minute: '2026-12-02 20:40:00',
                  model: 'openai/gpt-4o-mini',
                  provider: 'OpenAI',
                  request_count: 4,
                  total_usage: 0.02,
                  tokens_prompt: 400,
                  tokens_completion: 200,
                  cached_tokens: null,
                  reasoning_tokens: null
                }
              ]
            }
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: {
            data: [
              { date__minute: '2026-12-02 20:40:00', request_count: 3, total_usage: 0.015, tokens_prompt: 300, tokens_completion: 150 },
              { date__minute: '2026-12-02 20:41:00', request_count: 1, total_usage: 0.005, tokens_prompt: 100, tokens_completion: 50 }
            ]
          }
        }), { status: 200 })
      }
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  try {
    await worker.request('quota.setManagementKey', { key: 'sk-or-v1-mgmt-live' })

    const r30d = await worker.request('quota.getAnalytics', { range: '30d' })
    assert.equal(r30d.ok, true)
    assert.equal(r30d.data?.source, 'analytics-api')
    assert.equal(r30d.data?.totalRequests, 30)
    assert.equal(Math.abs((r30d.data?.spend30d || 0) - 0.6) < 1e-9, true)
    assert.equal(r30d.data?.promptTokens, 3000)
    assert.equal(r30d.data?.completionTokens, 1500)
    assert.equal(r30d.data?.totalTokens, 4500)
    assert.equal(r30d.data?.cachedTokens, 500)
    assert.equal(r30d.data?.reasoningTokens, 100)
    assert.equal(r30d.data?.activeDays, 2)
    assert.equal(r30d.data?.avgRequestsPerActiveDay, 15)
    assert.deepEqual(r30d.data?.dailySeries.map((d: any) => d.date), ['2026-12-01', '2026-12-02'])
    assert.equal(r30d.data?.topModels.length, 2)

    assert.equal(seenBodies.length >= 2, true)
    assert.deepEqual(seenBodies[0].metrics, [
      'request_count',
      'total_usage',
      'tokens_prompt',
      'tokens_completion',
      'cached_tokens',
      'reasoning_tokens'
    ])

    const r30m = await worker.request('quota.getAnalytics', { range: '30m' })
    assert.equal(r30m.ok, true)
    assert.equal(r30m.data?.granularity, 'minute')
    assert.equal(r30m.data?.totalRequests, 4)
    assert.equal(r30m.data?.totalTokens, 600)
    assert.equal(r30m.data?.activeDays, 2)
    assert.equal(r30m.data?.avgRequestsPerActiveDay, 4)
    assert.deepEqual(
      r30m.data?.dailySeries.map((d: any) => d.date),
      ['2026-12-02T20:40:00Z', '2026-12-02T20:41:00Z']
    )
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('legacy analyticsCacheByRange entries without v: 2 are ignored on hydration and re-fetched', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-cache-v2-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')

  const host = mockHost({
    storage: {
      analyticsCacheByRange: {
        '30d': {
          fetchedAt: Date.now(),
          data: { range: '30d', totalRequests: 0, balance: 99.99, topModels: [], dailySeries: [] }
        }
      }
    }
  })
  const worker = await mountWorker(main, { host })

  let queryCalls = 0
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url)
    if (u.endsWith('/api/v1/credits')) {
      return new Response(JSON.stringify({ data: { total_credits: 10, total_usage: 2 } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/analytics/meta')) {
      return new Response(JSON.stringify({
        data: {
          metrics: [{ name: 'request_count' }, { name: 'total_usage' }, { name: 'tokens_prompt' }, { name: 'tokens_completion' }],
          dimensions: [{ name: 'model' }, { name: 'provider' }]
        }
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/analytics/query')) {
      queryCalls += 1
      return new Response(JSON.stringify({
        data: {
          data: [
            { created_at__day: '2026-12-02', model: 'openai/gpt-4o-mini', provider: 'OpenAI', request_count: 7, total_usage: 0.05, tokens_prompt: 700, tokens_completion: 300 }
          ]
        }
      }), { status: 200 })
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  try {
    await worker.request('quota.setManagementKey', { key: 'sk-or-v1-mgmt-v2' })
    const res = await worker.request('quota.getAnalytics', { range: '30d' })
    assert.equal(res.ok, true)
    assert.equal(res.cached, false)
    assert.equal(queryCalls >= 2, true)
    assert.equal(res.data?.totalRequests, 7)
    assert.equal(res.data?.balance, 8)
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('fetchWithRetry retries once on transient TypeError fetch failed and succeeds', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-retry-once-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-retry-once-test'

  let calls = 0
  let sawCloseHeader = false
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    calls += 1
    const h = init?.headers as Record<string, string> | undefined
    if (h && (h.Connection === 'close' || h.connection === 'close')) sawCloseHeader = true
    if (calls === 1) {
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
      err.cause = { code: 'ECONNRESET', message: 'socket hang up' }
      throw err
    }
    return new Response(JSON.stringify({
      data: { free_model_daily_requests: { used: 120, limit: 1000, remaining: 880 }, is_free_tier: true }
    }), { status: 200 })
  }) as typeof fetch

  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  try {
    const res = await worker.request('quota.get', {})
    assert.equal(calls, 2)
    assert.equal(sawCloseHeader, true)
    assert.equal(res.ok, true)
    assert.equal(res.stale, false)
    assert.equal(res.error, undefined)
    assert.equal(res.used, 120)
    assert.equal(res.remaining, 880)
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('persistent network failure preserves lastGoodSnapshot as stale, deduplicates logs, logs recovery, and formats status bar as warning', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-stale-net-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-stale-net-test'

  let failNet = false
  globalThis.fetch = (async () => {
    if (failNet) {
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
      err.cause = { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }
      throw err
    }
    return new Response(JSON.stringify({
      data: { free_model_daily_requests: { used: 100, limit: 1000, remaining: 900 }, is_free_tier: true }
    }), { status: 200 })
  }) as typeof fetch

  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('quota.clearLogs', {})

    const good = await worker.request('quota.get', {})
    assert.equal(good.ok, true)
    assert.equal(good.used, 100)
    assert.equal(good.limit, 1000)
    assert.equal(good.remaining, 900)
    assert.equal(good.effectiveMode, 'turbo')

    failNet = true
    const stale1 = await worker.request('quota.get', {})
    const stale2 = await worker.request('quota.get', {})
    assert.equal(stale1.ok, false)
    assert.equal(stale1.stale, true)
    assert.equal(stale1.error, 'Network error (ETIMEDOUT)')
    assert.equal(stale1.used, 100)
    assert.equal(stale1.limit, 1000)
    assert.equal(stale1.remaining, 900)
    assert.equal(stale1.effectiveMode, 'turbo')

    assert.equal(stale2.ok, false)
    assert.equal(stale2.stale, true)
    assert.equal(stale2.remaining, 900)

    const logsDuringErr = await worker.request('quota.getLogs', {})
    const errCount = logsDuringErr.lines.filter((l: any) => l.line === 'quota.get failed: Network error (ETIMEDOUT)').length
    assert.equal(errCount, 1)

    const sbStale = formatStatusBar(stale1, null, Date.UTC(2026, 11, 2, 10, 0, 0))
    assert.equal(sbStale.tone, 'warning')
    assert.equal(sbStale.text.includes('!'), false)
    assert.equal(sbStale.text, 'OR 900/1k')
    assert.equal(sbStale.tooltip.includes('Network error (ETIMEDOUT)'), true)

    failNet = false
    const recovered1 = await worker.request('quota.get', {})
    const recovered2 = await worker.request('quota.get', {})
    assert.equal(recovered1.ok, true)
    assert.equal(recovered1.stale, false)
    assert.equal(recovered2.ok, true)

    const logsAfterRec = await worker.request('quota.getLogs', {})
    const recCount = logsAfterRec.lines.filter((l: any) => l.line === 'OpenRouter /api/v1/key recovered (HTTP 200)').length
    assert.equal(recCount, 1)
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('HTTP 401 after successful quota.get clears stale data and renders OR !', async () => {
  const origFetch = globalThis.fetch
  const origVault = process.env.QUOTA_PANEL_VAULT_PATH
  const origKeyFile = process.env.QUOTA_PANEL_KEY_FILE
  const origKey = process.env.OPENROUTER_API_KEY
  const tmpDir = mkdtempSync(join(tmpdir(), 'qp-401-clears-stale-'))
  process.env.QUOTA_PANEL_VAULT_PATH = join(tmpDir, 'vault.enc')
  process.env.QUOTA_PANEL_KEY_FILE = join(tmpDir, 'key.txt')
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-401-clear-test'

  let status = 200
  globalThis.fetch = (async () => {
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status })
    }
    return new Response(JSON.stringify({
      data: { free_model_daily_requests: { used: 50, limit: 1000, remaining: 950 }, is_free_tier: true }
    }), { status: 200 })
  }) as typeof fetch

  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  try {
    const good = await worker.request('quota.get', {})
    assert.equal(good.ok, true)
    assert.equal(good.remaining, 950)

    status = 401
    const bad = await worker.request('quota.get', {})
    assert.equal(bad.ok, false)
    assert.equal(bad.stale, false)
    assert.equal(bad.used, 0)
    assert.equal(bad.limit, 0)
    assert.equal(bad.remaining, 0)
    assert.equal(bad.error, 'OpenRouter 401')

    const sb = formatStatusBar(bad, null, Date.UTC(2026, 11, 2, 10, 0, 0))
    assert.equal(sb.tone, 'danger')
    assert.equal(sb.text, 'OR !')
  } finally {
    globalThis.fetch = origFetch
    if (origVault === undefined) delete process.env.QUOTA_PANEL_VAULT_PATH
    else process.env.QUOTA_PANEL_VAULT_PATH = origVault
    if (origKeyFile === undefined) delete process.env.QUOTA_PANEL_KEY_FILE
    else process.env.QUOTA_PANEL_KEY_FILE = origKeyFile
    if (origKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = origKey
    await worker.deactivate()
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
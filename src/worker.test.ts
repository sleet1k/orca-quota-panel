// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { aggregateAnalytics, mgmtGetOnly } from './worker'

test('stores thresholds and per-mode config, and reports them back', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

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
  await worker.deactivate()
})

test('extracts Tier 1 key usage stats and aggregates Tier 2 analytics with 403/429/cache handling', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })

  const origFetch = globalThis.fetch
  const origKey = process.env.OPENROUTER_API_KEY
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
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-free'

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
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-paid'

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
// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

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
  let mode: 'ok' | '403' | '429' | 'credits403' = 'ok'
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
          { date: '2026-11-26', model: 'anthropic/claude-3.5-sonnet', usage: 1.5, requests: 10, prompt_tokens: 4000, completion_tokens: 1000 },
          { date: '2026-11-27', model: 'openai/gpt-4o-mini', usage: 0.25, requests: 40, prompt_tokens: 12000, completion_tokens: 3000 },
          { date: '2026-11-27', model: 'anthropic/claude-3.5-sonnet', usage: 2.0, requests: 15, prompt_tokens: 6000, completion_tokens: 2000 }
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
    assert.equal(an1.data?.totalTokens, 28000)
    assert.equal(an1.data?.topModels[0].model, 'anthropic/claude-3.5-sonnet')
    assert.equal(an1.data?.topModels[0].spend, 3.5)
    assert.equal(an1.data?.dailySeries.length, 2)

    // Second call hits cache without extra fetches.
    const callsBeforeCache = fetchCalls
    const anCached = await worker.request('quota.getAnalytics', {})
    assert.equal(anCached.cached, true)
    assert.equal(fetchCalls, callsBeforeCache)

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
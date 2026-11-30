import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parseAlertThresholds, parseBridgeConfig } from '../src/config.ts'
import { handleFetch, handleScheduled, STATE_KV_KEY } from '../src/index.ts'
import type { Env, KVNamespaceLike, StoredState } from '../src/types.ts'

class MemoryKV implements KVNamespaceLike {
  store = new Map<string, string>()
  reads = 0
  writes = 0

  async get(key: string): Promise<string | null> {
    this.reads += 1
    return this.store.get(key) ?? null
  }

  async put(key: string, value: string): Promise<void> {
    this.writes += 1
    this.store.set(key, value)
  }

  resetCounts(): void {
    this.reads = 0
    this.writes = 0
  }
}

interface RecordedFetch {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function createMockFetch(status = 200, responseText = '{"status":1}') {
  const calls: RecordedFetch[] = []
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? 'GET'
    const headersObj: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        headersObj[k.toLowerCase()] = v
      })
    }
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, headers: headersObj, body })
    return new Response(responseText, { status })
  }
  return { calls, fetchFn }
}

function makeEnv(kv: MemoryKV, overrides: Partial<Env> = {}): Env {
  return {
    QUOTA_KV: kv,
    SYNC_TOKEN: 'sync-secret-token-123',
    ALERT_THRESHOLDS: '20,10',
    ALERT_ON_RESET: 'true',
    ALERT_BUCKETS: 'gemini-5h,gemini-weekly,3p-5h,3p-weekly',
    ...overrides
  }
}

function makeSamplePayload(
  nowMs: number,
  overrides: {
    gemini5h?: number
    geminiWeekly?: number
    claude5h?: number
    claudeWeekly?: number
    gemini5hReset?: string
    geminiWeeklyReset?: string
    claude5hReset?: string
    claudeWeeklyReset?: string
    updatedAt?: number
    extra?: Record<string, unknown>
  } = {}
) {
  return {
    updatedAt: overrides.updatedAt ?? nowMs,
    version: '1.5.20',
    model: {
      id: 'gemini-4-neon-high',
      display_name: 'Gemini 4 Neon (High)',
      effort: 'high'
    },
    quota: {
      'gemini-5h': {
        remaining_fraction: overrides.gemini5h ?? 0.98,
        reset_time: overrides.gemini5hReset ?? new Date(nowMs + (4 * 60 + 20) * 60_000).toISOString()
      },
      'gemini-weekly': {
        remaining_fraction: overrides.geminiWeekly ?? 0.86,
        reset_time:
          overrides.geminiWeeklyReset ?? new Date(nowMs + (6 * 24 + 12) * 3600_000).toISOString()
      },
      '3p-5h': {
        remaining_fraction: overrides.claude5h ?? 0.98,
        reset_time: overrides.claude5hReset ?? new Date(nowMs + (4 * 60 + 10) * 60_000).toISOString()
      },
      '3p-weekly': {
        remaining_fraction: overrides.claudeWeekly ?? 0.98,
        reset_time:
          overrides.claudeWeeklyReset ?? new Date(nowMs + (2 * 24 + 18) * 3600_000).toISOString()
      }
    },
    ...(overrides.extra ?? {})
  }
}

describe('watch-bridge config parsing', () => {
  test('parses ALERT_THRESHOLDS cleanly across valid, empty, default, and noisy inputs', () => {
    assert.deepEqual(parseAlertThresholds(undefined), [20, 10])
    assert.deepEqual(parseAlertThresholds('20,10'), [20, 10])
    assert.deepEqual(parseAlertThresholds('30,15,5'), [30, 15, 5])
    assert.deepEqual(parseAlertThresholds('25'), [25])
    assert.deepEqual(parseAlertThresholds(''), [])
    assert.deepEqual(parseAlertThresholds('   '), [])
    assert.deepEqual(parseAlertThresholds('5, 30, 15, 5, 0, 100, -10, abc, 12.5, 99, 1'), [99, 30, 15, 5, 1])
    assert.deepEqual(parseAlertThresholds('abc,0,100'), [])
  })

  test('parses ALERT_ON_RESET, ALERT_BUCKETS, Pushover, and ntfy config', () => {
    const kv = new MemoryKV()
    const cfg = parseBridgeConfig(
      makeEnv(kv, {
        ALERT_THRESHOLDS: '30,15,5',
        ALERT_ON_RESET: 'false',
        ALERT_BUCKETS: 'gemini-5h, 3p-5h, gemini-5h',
        PUSHOVER_TOKEN: 'ptok',
        PUSHOVER_USER: 'pusr',
        PUSHOVER_DEVICE: 'watch',
        PUSHOVER_PRIORITY: '1',
        PUSHOVER_SOUND: 'cosmic',
        NTFY_URL: 'https://ntfy.sh/my-secret-topic',
        NTFY_TOKEN: 'tk_abc'
      })
    )

    assert.deepEqual(cfg.alertThresholds, [30, 15, 5])
    assert.equal(cfg.alertOnReset, false)
    assert.deepEqual(cfg.alertBuckets, ['gemini-5h', '3p-5h'])
    assert.deepEqual(cfg.pushover, {
      token: 'ptok',
      user: 'pusr',
      device: 'watch',
      priority: '1',
      sound: 'cosmic'
    })
    assert.deepEqual(cfg.ntfy, {
      url: 'https://ntfy.sh/my-secret-topic',
      token: 'tk_abc'
    })
  })
})

describe('watch-bridge authentication & routing', () => {
  test('allows /health without auth and enforces tokens on GET and POST', async () => {
    const kv = new MemoryKV()
    const env = makeEnv(kv)

    const healthRes = await handleFetch(new Request('https://bridge.example/health'), env)
    assert.equal(healthRes.status, 200)
    assert.deepEqual(await healthRes.json(), { ok: true, service: 'agy-quota-watch-bridge' })

    // Missing token -> 401
    const getNoAuth = await handleFetch(new Request('https://bridge.example/quota'), env)
    assert.equal(getNoAuth.status, 401)

    // Wrong token -> 401
    const getWrong = await handleFetch(
      new Request('https://bridge.example/quota', {
        headers: { Authorization: 'Bearer wrong-token' }
      }),
      env
    )
    assert.equal(getWrong.status, 401)

    // GET accepts Bearer, X-API-Token, and ?token= (falling back to SYNC_TOKEN when READ_TOKEN unset)
    for (const req of [
      new Request('https://bridge.example/quota', {
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      new Request('https://bridge.example/quota', {
        headers: { 'X-API-Token': 'sync-secret-token-123' }
      }),
      new Request('https://bridge.example/quota?token=sync-secret-token-123')
    ]) {
      const res = await handleFetch(req, env)
      assert.equal(res.status, 200)
    }

    // POST rejects ?token= and X-API-Token — Bearer ONLY
    const postQuery = await handleFetch(
      new Request('https://bridge.example/quota?token=sync-secret-token-123', {
        method: 'POST',
        body: JSON.stringify(makeSamplePayload(1_700_000_000_000))
      }),
      env
    )
    assert.equal(postQuery.status, 401)

    const postHeader = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { 'X-API-Token': 'sync-secret-token-123' },
        body: JSON.stringify(makeSamplePayload(1_700_000_000_000))
      }),
      env
    )
    assert.equal(postHeader.status, 401)

    // Separate READ_TOKEN restricts GET to READ_TOKEN while POST stays on SYNC_TOKEN
    const splitEnv = makeEnv(kv, { READ_TOKEN: 'read-only-token-999' })
    const getWithSyncOnSplit = await handleFetch(
      new Request('https://bridge.example/quota?token=sync-secret-token-123'),
      splitEnv
    )
    assert.equal(getWithSyncOnSplit.status, 401)

    const getWithReadOnSplit = await handleFetch(
      new Request('https://bridge.example/quota?token=read-only-token-999'),
      splitEnv
    )
    assert.equal(getWithReadOnSplit.status, 200)

    const postWithReadOnSplit = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer read-only-token-999' },
        body: JSON.stringify(makeSamplePayload(1_700_000_000_000))
      }),
      splitEnv
    )
    assert.equal(postWithReadOnSplit.status, 401)

    // Missing SYNC_TOKEN fails closed (503)
    const unconfiguredEnv = makeEnv(kv, { SYNC_TOKEN: '' })
    const unconfiguredRes = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer anything' },
        body: '{}'
      }),
      unconfiguredEnv
    )
    assert.equal(unconfiguredRes.status, 503)
  })
})

describe('watch-bridge GET /quota formatting & dynamic fields', () => {
  test('returns clean empty state when KV has no snapshot yet', async () => {
    const kv = new MemoryKV()
    const env = makeEnv(kv)

    const jsonRes = await handleFetch(
      new Request('https://bridge.example/quota', {
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      env
    )
    assert.equal(jsonRes.status, 200)
    const body = (await jsonRes.json()) as Record<string, unknown>
    assert.equal(body.status, 'empty')
    assert.equal(body.line1, 'AGY sin lectura')
    assert.equal(body.line2, '')
    assert.equal(body.compact, 'AGY --')
    assert.equal(body.tone, 'neutral')
    assert.equal(body.minPercent, null)
    assert.equal(kv.reads, 1)
    assert.equal(kv.writes, 0)

    const textRes = await handleFetch(
      new Request('https://bridge.example/quota?format=text', {
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      env
    )
    assert.equal(textRes.status, 200)
    assert.ok(textRes.headers.get('content-type')?.includes('text/plain'))
    assert.ok((await textRes.text()).includes('Sin lectura'))
  })

  test('returns watch complication JSON, ?format=text, and recomputes staleMinutes/resetInSeconds/resetPassed dynamically', async () => {
    const kv = new MemoryKV()
    const env = makeEnv(kv)
    const t0 = Date.parse('2026-11-30T11:30:33.109Z')
    const payload = makeSamplePayload(t0, {
      extra: {
        credentials: 'should-be-stripped',
        cwd: '/Users/secret/project',
        transcript: 'never store this'
      }
    })

    const postRes = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sync-secret-token-123',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      }),
      env,
      { nowMs: () => t0 }
    )
    assert.equal(postRes.status, 200)
    assert.deepEqual(await postRes.json(), { ok: true, changed: true, alertsSent: 0 })

    // Verify unexpected/sensitive fields were stripped from KV
    const storedRaw = kv.store.get(STATE_KV_KEY)!
    assert.ok(!storedRaw.includes('should-be-stripped'))
    assert.ok(!storedRaw.includes('/Users/secret/project'))
    assert.ok(!storedRaw.includes('never store this'))

    // Read 12 minutes later
    const tRead = t0 + 12 * 60_000
    const getRes = await handleFetch(
      new Request('https://bridge.example/quota', {
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      env,
      { nowMs: () => tRead }
    )
    assert.equal(getRes.status, 200)
    const json = (await getRes.json()) as Record<string, any>

    assert.equal(json.status, 'ok')
    assert.equal(json.gemini5h, 98)
    assert.equal(json.geminiWeekly, 86)
    assert.equal(json.claude5h, 98)
    assert.equal(json.claudeWeekly, 98)
    assert.equal(json.gemini5hText, '98%')
    assert.equal(json.geminiWeeklyText, '86%')
    assert.equal(json.claude5hText, '98%')
    assert.equal(json.claudeWeeklyText, '98%')
    assert.equal(json.line1, 'G  98% 5h • 86% W')
    assert.equal(json.line2, '3P 98% 5h • 98% W')
    assert.equal(json.compact, 'G 98/86 · 3P 98/98')
    assert.equal(json.singleLine, 'AGY Gemini 98% 5h • 86% W  Claude/GPT 98% 5h • 98% W')
    assert.equal(json.minPercent, 86)
    assert.equal(json.tone, 'success')
    assert.equal(json.updatedAt, t0)
    assert.equal(json.updatedAtIso, '2026-11-30T11:30:33.109Z')
    assert.equal(json.staleMinutes, 12)
    assert.equal(json.buckets['gemini-5h'].resetPassed, false)
    assert.equal(json.buckets['gemini-5h'].resetInSeconds, (4 * 60 + 8) * 60)

    // Check ?format=text at tRead
    const textRes = await handleFetch(
      new Request('https://bridge.example/quota?format=text', {
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      env,
      { nowMs: () => tRead }
    )
    const text = await textRes.text()
    assert.equal(
      text,
      [
        'AGY Quota',
        'Gemini: 98% (5h, reset 4h 8m) · 86% (W, reset 6d 11h)',
        'Claude/GPT: 98% (5h, reset 3h 58m) · 98% (W, reset 2d 17h)',
        'Actualizado hace 12m'
      ].join('\n')
    )

    // Advance past gemini-5h reset_time -> resetInSeconds=0 and resetPassed=true
    const tAfterReset = t0 + 5 * 3600_000
    const getAfter = await handleFetch(
      new Request('https://bridge.example/quota', {
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      env,
      { nowMs: () => tAfterReset }
    )
    const jsonAfter = (await getAfter.json()) as Record<string, any>
    assert.equal(jsonAfter.buckets['gemini-5h'].resetPassed, true)
    assert.equal(jsonAfter.buckets['gemini-5h'].resetInSeconds, 0)
    assert.equal(jsonAfter.staleMinutes, 300)
  })
})

describe('watch-bridge dedupe, threshold alerts, recovery, and cron resets', () => {
  test('dedupes unchanged POST snapshots (0 KV writes) and avoids threshold spam across same reset window', async () => {
    const kv = new MemoryKV()
    const mock = createMockFetch()
    const env = makeEnv(kv, {
      ALERT_THRESHOLDS: '20,10',
      PUSHOVER_TOKEN: 'app-tok',
      PUSHOVER_USER: 'user-key',
      PUSHOVER_DEVICE: 'watch-ultra',
      PUSHOVER_PRIORITY: '0',
      PUSHOVER_SOUND: 'intermission'
    })
    const t0 = Date.parse('2026-11-30T12:00:00Z')
    const resetWindow1 = '2026-11-30T16:00:00.000Z'

    const post = (payload: unknown, now = t0) =>
      handleFetch(
        new Request('https://bridge.example/quota', {
          method: 'POST',
          headers: { Authorization: 'Bearer sync-secret-token-123' },
          body: JSON.stringify(payload)
        }),
        env,
        { nowMs: () => now, fetchFn: mock.fetchFn }
      )

    // 1. Healthy initial snapshot -> 1 KV write, 0 alerts
    const r1 = await post(makeSamplePayload(t0, { gemini5h: 0.5, gemini5hReset: resetWindow1 }))
    assert.deepEqual(await r1.json(), { ok: true, changed: true, alertsSent: 0 })
    assert.equal(kv.writes, 1)
    assert.equal(mock.calls.length, 0)

    // 2. Identical quota with newer updatedAt -> 0 KV writes, changed=false
    kv.resetCounts()
    const r2 = await post(
      makeSamplePayload(t0, {
        gemini5h: 0.5,
        gemini5hReset: resetWindow1,
        updatedAt: t0 + 60_000
      }),
      t0 + 60_000
    )
    assert.deepEqual(await r2.json(), { ok: true, changed: false, alertsSent: 0 })
    assert.equal(kv.reads, 1)
    assert.equal(kv.writes, 0)

    // 3. Cross 20% threshold (18%) -> 1 Pushover alert
    const r3 = await post(
      makeSamplePayload(t0, { gemini5h: 0.18, gemini5hReset: resetWindow1 }),
      t0 + 120_000
    )
    assert.deepEqual(await r3.json(), { ok: true, changed: true, alertsSent: 1 })
    assert.equal(mock.calls.length, 1)
    assert.equal(mock.calls[0].url, 'https://api.pushover.net/1/messages.json')
    const form = new URLSearchParams(mock.calls[0].body)
    assert.equal(form.get('token'), 'app-tok')
    assert.equal(form.get('user'), 'user-key')
    assert.equal(form.get('device'), 'watch-ultra')
    assert.equal(form.get('sound'), 'intermission')
    assert.equal(form.get('title'), 'AGY Quota baja')
    assert.ok(form.get('message')?.includes('Gemini 5h: 18%'))
    assert.ok(form.get('message')?.includes('<= 20%'))

    // 4. Drop further within same threshold band (15%) -> 0 new alerts
    const r4 = await post(
      makeSamplePayload(t0, { gemini5h: 0.15, gemini5hReset: resetWindow1 }),
      t0 + 180_000
    )
    assert.deepEqual(await r4.json(), { ok: true, changed: true, alertsSent: 0 })
    assert.equal(mock.calls.length, 1)

    // 5. Cross 10% threshold (9%) -> 1 critical alert
    const r5 = await post(
      makeSamplePayload(t0, { gemini5h: 0.09, gemini5hReset: resetWindow1 }),
      t0 + 240_000
    )
    assert.deepEqual(await r5.json(), { ok: true, changed: true, alertsSent: 1 })
    assert.equal(mock.calls.length, 2)
    const form2 = new URLSearchParams(mock.calls[1].body)
    assert.equal(form2.get('title'), 'AGY Quota critica')
    assert.ok(form2.get('message')?.includes('9%'))
    assert.ok(form2.get('message')?.includes('<= 10%'))

    // 6. Repeat 8% in same window -> 0 alerts
    const r6 = await post(
      makeSamplePayload(t0, { gemini5h: 0.08, gemini5hReset: resetWindow1 }),
      t0 + 300_000
    )
    assert.deepEqual(await r6.json(), { ok: true, changed: true, alertsSent: 0 })
    assert.equal(mock.calls.length, 2)

    // 7. New reset_time window with 18% -> dedupe reset cleanly, alerts once for new window!
    const resetWindow2 = '2026-11-30T21:00:00.000Z'
    const r7 = await post(
      makeSamplePayload(t0, { gemini5h: 0.18, gemini5hReset: resetWindow2 }),
      t0 + 5 * 3600_000
    )
    assert.deepEqual(await r7.json(), { ok: true, changed: true, alertsSent: 1 })
    assert.equal(mock.calls.length, 3)
  })

  test('multi-threshold jump (25% -> 8%) fires ONE alert for lowest threshold and marks both notified', async () => {
    const kv = new MemoryKV()
    const mock = createMockFetch()
    const env = makeEnv(kv, {
      ALERT_THRESHOLDS: '20,10',
      NTFY_URL: 'https://ntfy.sh/agy-test-topic',
      NTFY_TOKEN: 'ntfy-secret'
    })
    const t0 = Date.parse('2026-11-30T12:00:00Z')
    const resetWindow = '2026-11-30T16:00:00.000Z'

    const post = (frac: number) =>
      handleFetch(
        new Request('https://bridge.example/quota', {
          method: 'POST',
          headers: { Authorization: 'Bearer sync-secret-token-123' },
          body: JSON.stringify(makeSamplePayload(t0, { claude5h: frac, claude5hReset: resetWindow }))
        }),
        env,
        { nowMs: () => t0, fetchFn: mock.fetchFn }
      )

    await post(0.25)
    assert.equal(mock.calls.length, 0)

    // Jump straight from 25% to 8%
    const res = await post(0.08)
    assert.deepEqual(await res.json(), { ok: true, changed: true, alertsSent: 1 })
    assert.equal(mock.calls.length, 1)
    assert.equal(mock.calls[0].url, 'https://ntfy.sh/agy-test-topic')
    assert.equal(mock.calls[0].headers.authorization, 'Bearer ntfy-secret')
    assert.equal(mock.calls[0].headers.title, 'AGY Quota critica')
    assert.equal(mock.calls[0].headers.priority, 'high')
    assert.ok(mock.calls[0].body.includes('Claude/GPT 5h: 8%'))
    assert.ok(mock.calls[0].body.includes('<= 10%'))

    // Verify stored alertState marked BOTH 20 and 10
    const stored = JSON.parse(kv.store.get(STATE_KV_KEY)!) as StoredState
    assert.deepEqual(stored.alertState.buckets['3p-5h'].notifiedThresholds, [20, 10])

    // Subsequent drop to 5% sends 0 alerts
    const res2 = await post(0.05)
    assert.deepEqual(await res2.json(), { ok: true, changed: true, alertsSent: 0 })
    assert.equal(mock.calls.length, 1)
  })

  test('Cron fires reset alert once when low bucket reaches reset_time and does 0 KV writes when idle', async () => {
    const kv = new MemoryKV()
    const mock = createMockFetch()
    const env = makeEnv(kv, {
      ALERT_THRESHOLDS: '20,10',
      ALERT_ON_RESET: 'true',
      PUSHOVER_TOKEN: 'ptok',
      PUSHOVER_USER: 'pusr'
    })
    const t0 = Date.parse('2026-11-30T12:00:00Z')
    const resetTime = '2026-11-30T15:00:00.000Z'

    // Idle cron on empty KV -> 1 read, 0 writes
    const idleEmpty = await handleScheduled(
      { cron: '*/10 * * * *', scheduledTime: t0 },
      env,
      { nowMs: () => t0, fetchFn: mock.fetchFn }
    )
    assert.deepEqual(idleEmpty, { alertsSent: 0, kvWritten: false })
    assert.equal(kv.reads, 1)
    assert.equal(kv.writes, 0)

    // Drop gemini-5h to 15%
    await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' },
        body: JSON.stringify(makeSamplePayload(t0, { gemini5h: 0.15, gemini5hReset: resetTime }))
      }),
      env,
      { nowMs: () => t0, fetchFn: mock.fetchFn }
    )
    assert.equal(mock.calls.length, 1)

    // Cron BEFORE reset_time -> 1 read, 0 writes, 0 alerts
    kv.resetCounts()
    const beforeReset = await handleScheduled(
      { cron: '*/10 * * * *', scheduledTime: Date.parse('2026-11-30T14:50:00Z') },
      env,
      { nowMs: () => Date.parse('2026-11-30T14:50:00Z'), fetchFn: mock.fetchFn }
    )
    assert.deepEqual(beforeReset, { alertsSent: 0, kvWritten: false })
    assert.equal(kv.reads, 1)
    assert.equal(kv.writes, 0)

    // Cron AFTER reset_time -> 1 alert, 1 read, 1 write
    kv.resetCounts()
    const atReset = await handleScheduled(
      { cron: '*/10 * * * *', scheduledTime: Date.parse('2026-11-30T15:05:00Z') },
      env,
      { nowMs: () => Date.parse('2026-11-30T15:05:00Z'), fetchFn: mock.fetchFn }
    )
    assert.deepEqual(atReset, { alertsSent: 1, kvWritten: true })
    assert.equal(kv.reads, 1)
    assert.equal(kv.writes, 1)
    assert.equal(mock.calls.length, 2)
    const resetForm = new URLSearchParams(mock.calls[1].body)
    assert.equal(resetForm.get('title'), 'AGY Quota reiniciada')
    assert.ok(resetForm.get('message')?.includes('Gemini 5h ya cumplió su hora de reinicio'))

    // Subsequent Cron run -> 0 alerts, 1 read, 0 KV writes!
    kv.resetCounts()
    const repeatCron = await handleScheduled(
      { cron: '*/10 * * * *', scheduledTime: Date.parse('2026-11-30T15:15:00Z') },
      env,
      { nowMs: () => Date.parse('2026-11-30T15:15:00Z'), fetchFn: mock.fetchFn }
    )
    assert.deepEqual(repeatCron, { alertsSent: 0, kvWritten: false })
    assert.equal(kv.reads, 1)
    assert.equal(kv.writes, 0)

    // Later POST with recovered 100% and new reset_time does NOT duplicate the reset alert
    const postRecovered = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' },
        body: JSON.stringify(
          makeSamplePayload(t0, {
            gemini5h: 1.0,
            gemini5hReset: '2026-11-30T20:20:00.000Z'
          })
        )
      }),
      env,
      { nowMs: () => Date.parse('2026-11-30T15:20:00Z'), fetchFn: mock.fetchFn }
    )
    assert.deepEqual(await postRecovered.json(), { ok: true, changed: true, alertsSent: 0 })
    assert.equal(mock.calls.length, 2)
  })

  test('recovery to >= 95% on POST before Cron sends one recovery alert', async () => {
    const kv = new MemoryKV()
    const mock = createMockFetch()
    const env = makeEnv(kv, {
      ALERT_THRESHOLDS: '20,10',
      ALERT_ON_RESET: 'true',
      NTFY_URL: 'https://ntfy.sh/agy-recovery-test'
    })
    const t0 = Date.parse('2026-11-30T12:00:00Z')

    // Drop to 12%
    await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' },
        body: JSON.stringify(
          makeSamplePayload(t0, { gemini5h: 0.12, gemini5hReset: '2026-11-30T15:00:00.000Z' })
        )
      }),
      env,
      { nowMs: () => t0, fetchFn: mock.fetchFn }
    )
    assert.equal(mock.calls.length, 1)

    // Recover to 98% with new reset window before cron runs
    const recRes = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' },
        body: JSON.stringify(
          makeSamplePayload(t0, { gemini5h: 0.98, gemini5hReset: '2026-11-30T20:01:00.000Z' })
        )
      }),
      env,
      { nowMs: () => Date.parse('2026-11-30T15:01:00Z'), fetchFn: mock.fetchFn }
    )
    assert.deepEqual(await recRes.json(), { ok: true, changed: true, alertsSent: 1 })
    assert.equal(mock.calls.length, 2)
    assert.equal(mock.calls[1].headers.title, 'AGY Quota reiniciada')
    assert.ok(mock.calls[1].body.includes('Gemini 5h'))
    assert.ok(mock.calls[1].body.includes('98%'))
  })

  test('POST /test-alert sends via configured providers and returns 400 when none configured', async () => {
    const kv = new MemoryKV()
    const mock = createMockFetch()

    const noProviderEnv = makeEnv(kv)
    const errRes = await handleFetch(
      new Request('https://bridge.example/test-alert', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      noProviderEnv,
      { fetchFn: mock.fetchFn }
    )
    assert.equal(errRes.status, 400)

    const bothEnv = makeEnv(kv, {
      PUSHOVER_TOKEN: 'ptok',
      PUSHOVER_USER: 'pusr',
      NTFY_URL: 'https://ntfy.sh/test-topic',
      NTFY_TOKEN: 'ntok'
    })
    const okRes = await handleFetch(
      new Request('https://bridge.example/test-alert', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' }
      }),
      bothEnv,
      { fetchFn: mock.fetchFn }
    )
    assert.equal(okRes.status, 200)
    assert.deepEqual(await okRes.json(), { ok: true, providers: ['pushover', 'ntfy'] })
    assert.equal(mock.calls.length, 2)
  })

  test('respects ALERT_BUCKETS scoping, ALERT_THRESHOLDS="", and ALERT_ON_RESET="false"', async () => {
    const kv = new MemoryKV()
    const mock = createMockFetch()
    const t0 = Date.parse('2026-11-30T12:00:00Z')
    const resetTime = '2026-11-30T15:00:00.000Z'

    // Only monitor gemini-5h; claude5h at 5% must NOT alert
    const scopedEnv = makeEnv(kv, {
      ALERT_BUCKETS: 'gemini-5h',
      ALERT_THRESHOLDS: '20,10',
      ALERT_ON_RESET: 'false',
      PUSHOVER_TOKEN: 'ptok',
      PUSHOVER_USER: 'pusr'
    })

    const r1 = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' },
        body: JSON.stringify(
          makeSamplePayload(t0, {
            gemini5h: 0.15,
            gemini5hReset: resetTime,
            claude5h: 0.05,
            claude5hReset: resetTime
          })
        )
      }),
      scopedEnv,
      { nowMs: () => t0, fetchFn: mock.fetchFn }
    )
    assert.deepEqual(await r1.json(), { ok: true, changed: true, alertsSent: 1 })
    assert.equal(mock.calls.length, 1)
    assert.ok(new URLSearchParams(mock.calls[0].body).get('message')?.includes('Gemini 5h'))

    // ALERT_ON_RESET=false -> Cron past reset_time sends 0 alerts and 0 KV writes
    kv.resetCounts()
    const cronRes = await handleScheduled(
      { cron: '*/10 * * * *', scheduledTime: Date.parse('2026-11-30T15:10:00Z') },
      scopedEnv,
      { nowMs: () => Date.parse('2026-11-30T15:10:00Z'), fetchFn: mock.fetchFn }
    )
    assert.deepEqual(cronRes, { alertsSent: 0, kvWritten: false })
    assert.equal(kv.writes, 0)

    // ALERT_THRESHOLDS="" -> threshold alerts disabled completely
    const kv2 = new MemoryKV()
    const mock2 = createMockFetch()
    const disabledThreshEnv = makeEnv(kv2, {
      ALERT_THRESHOLDS: '',
      PUSHOVER_TOKEN: 'ptok',
      PUSHOVER_USER: 'pusr'
    })
    const r2 = await handleFetch(
      new Request('https://bridge.example/quota', {
        method: 'POST',
        headers: { Authorization: 'Bearer sync-secret-token-123' },
        body: JSON.stringify(makeSamplePayload(t0, { gemini5h: 0.02, claude5h: 0.01 }))
      }),
      disabledThreshEnv,
      { nowMs: () => t0, fetchFn: mock2.fetchFn }
    )
    assert.deepEqual(await r2.json(), { ok: true, changed: true, alertsSent: 0 })
    assert.equal(mock2.calls.length, 0)
  })
})

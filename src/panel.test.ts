import {
  afterEach,
  assert,
  describe,
  mockHost,
  mount,
  test,
  type TestPanel
} from 'orca/testing'
import * as panelModule from './panel'
import type { QuotaRefreshResult, QuotaState } from './protocol'

let panel: TestPanel | undefined

afterEach(() => {
  panel?.unmount()
  panel = undefined
})

const NOW = 1_700_000_000_000

function makeState(overrides: Partial<QuotaState> = {}): QuotaState {
  return {
    snapshot: {
      email: 'dev@example.com',
      plan_tier: 'Pro',
      model: {
        id: 'gemini-4-neon-high',
        display_name: 'Gemini 4 Neon (High)'
      },
      version: '1.5.20',
      updatedAt: NOW - 60_000,
      quota: {
        'gemini-5h': {
          remaining_fraction: 0.99,
          reset_time: new Date(NOW + 4 * 3600_000).toISOString()
        },
        'gemini-weekly': {
          remaining_fraction: 0.88,
          reset_time: new Date(NOW + 5 * 86_400_000).toISOString()
        },
        '3p-5h': {
          remaining_fraction: 0.5,
          reset_time: new Date(NOW + 2 * 3600_000).toISOString()
        },
        '3p-weekly': {
          remaining_fraction: 0.9,
          reset_time: new Date(NOW + 6 * 86_400_000).toISOString()
        }
      }
    },
    snapshotPath: '/Users/dev/.gemini/antigravity-cli/quota-snapshot.json',
    passiveCapture: {
      configured: true,
      settingsPath: '/Users/dev/.gemini/antigravity-cli/settings.json',
      scriptPath: '/Users/dev/.gemini/antigravity-cli/agy-quota-capture.sh',
      reason: 'ok',
      command: '~/.gemini/antigravity-cli/agy-quota-capture.sh',
      enabled: true,
      stackWithDefault: true
    },
    watchBridge: {
      configured: false,
      enabled: false,
      configPath: '/Users/dev/.gemini/antigravity-cli/watch-sync.json',
      lastSyncedAt: null,
      lastError: null
    },
    refreshing: false,
    cooldownUntil: null,
    lastError: null,
    ...overrides
  }
}

describe('AGY Quota sidebar panel', () => {
  test('never calls quota.refresh on mount and renders healthy 4-bucket quota', async () => {
    let refreshCalls = 0
    let getCalls = 0

    const host = mockHost({
      requests: {
        'quota.get': () => {
          getCalls += 1
          return makeState()
        },
        'quota.refresh': () => {
          refreshCalls += 1
          return { ok: true, status: 'updated', state: makeState() }
        }
      }
    })

    panel = await mount(panelModule, { host })

    assert.equal(getCalls, 1)
    assert.equal(refreshCalls, 0)
    assert.ok(panel.find({ text: /Gemini/ }))
    assert.ok(panel.find({ text: /Claude \/ GPT/ }))
    assert.ok(panel.find({ text: '99% restante' }))
    assert.ok(panel.find({ text: '88% restante' }))
    assert.ok(panel.find({ text: '50% restante' }))
    assert.ok(panel.find({ text: '90% restante' }))
    assert.ok(panel.find({ text: 'Activa' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('renders empty state and unconfigured passive capture guidance', async () => {
    const emptyState = makeState({
      snapshot: null,
      passiveCapture: {
        configured: false,
        settingsPath: '/Users/dev/.gemini/antigravity-cli/settings.json',
        scriptPath: '/Users/dev/.gemini/antigravity-cli/agy-quota-capture.sh',
        reason: 'no_statusline'
      }
    })

    const host = mockHost({
      requests: {
        'quota.get': () => emptyState
      }
    })

    panel = await mount(panelModule, { host })
    assert.ok(panel.find({ text: /Sin lectura de cuota/ }))
    assert.ok(panel.find({ text: 'No configurada' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('manual refresh button handles updated, cooldown, and error responses cleanly', async () => {
    let attempt = 0
    const updatedState = makeState({
      cooldownUntil: Date.now() + 60_000,
      snapshot: {
        ...makeState().snapshot!,
        quota: {
          'gemini-5h': { remaining_fraction: 0.77 }
        }
      }
    })

    const host = mockHost({
      requests: {
        'quota.get': () => makeState({ snapshot: null }),
        'quota.refresh': (): QuotaRefreshResult => {
          attempt += 1
          if (attempt === 1) {
            return { ok: true, status: 'updated', state: updatedState }
          }
          if (attempt === 2) {
            return {
              ok: false,
              status: 'cooldown',
              retryAfterMs: 42_000,
              state: updatedState
            }
          }
          return {
            ok: false,
            status: 'error',
            error: 'No se encontró "agy" en PATH.',
            state: makeState({ lastError: 'No se encontró "agy" en PATH.' })
          }
        }
      }
    })

    panel = await mount(panelModule, { host })
    assert.ok(panel.find({ text: /Sin lectura de cuota/ }))

    // 1st click: refreshes successfully
    await panel.press({ role: 'button', text: 'Refrescar' })
    assert.ok(panel.find({ text: '77% restante' }))

    // 2nd click: shows cooldown notice
    await panel.press({ role: 'button', text: 'Refrescar' })
    assert.ok(panel.find({ text: /Espera antes de volver a refrescar/ }))

    // 3rd click: shows inline error callout
    await panel.press({ role: 'button', text: 'Refrescar' })
    assert.ok(panel.find({ text: /No se encontró "agy" en PATH/ }))

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('updates live when worker pushes quota.updated event', async () => {
    const host = mockHost({
      requests: {
        'quota.get': () => makeState({ snapshot: null })
      }
    })

    panel = await mount(panelModule, { host })
    assert.ok(panel.find({ text: /Sin lectura de cuota/ }))

    await panel.post('quota.updated', makeState())
    assert.ok(panel.find({ text: '99% restante' }))
    assert.ok(panel.find({ text: '50% restante' }))
    assert.ok(panel.find({ text: 'No configurado (opcional)' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('displays Watch Bridge connected and error states cleanly', async () => {
    const connectedState = makeState({
      watchBridge: {
        configured: true,
        enabled: true,
        configPath: '/Users/dev/.gemini/antigravity-cli/watch-sync.json',
        url: 'https://agy-quota-bridge.example.workers.dev',
        lastSyncedAt: NOW - 15_000,
        lastError: null
      }
    })

    const host = mockHost({
      requests: {
        'quota.get': () => connectedState
      }
    })

    panel = await mount(panelModule, { host })
    assert.ok(panel.find({ text: 'Apple Watch / alertas' }))
    assert.ok(panel.find({ text: 'Conectado' }))
    assert.ok(panel.find({ text: /Última sincronización:/ }))

    await panel.post(
      'quota.updated',
      makeState({
        watchBridge: {
          configured: true,
          enabled: true,
          configPath: '/Users/dev/.gemini/antigravity-cli/watch-sync.json',
          url: 'https://agy-quota-bridge.example.workers.dev',
          lastSyncedAt: NOW - 15_000,
          lastError: 'HTTP 401'
        }
      })
    )
    assert.ok(panel.find({ text: 'Error de sincronización' }))
    assert.ok(panel.find({ text: /HTTP 401/ }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })
})

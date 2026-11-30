import { defineCheck } from 'orca/testing'
import type { QuotaState } from './protocol'

const NOW = Date.now()

const BASE_PASSIVE_OK = {
  configured: true,
  settingsPath: '/Users/dev/.gemini/antigravity-cli/settings.json',
  scriptPath: '/Users/dev/.gemini/antigravity-cli/agy-quota-capture.sh',
  reason: 'ok' as const,
  command: '~/.gemini/antigravity-cli/agy-quota-capture.sh',
  enabled: true,
  stackWithDefault: true
}

const BASE_PASSIVE_MISSING = {
  configured: false,
  settingsPath: '/Users/dev/.gemini/antigravity-cli/settings.json',
  scriptPath: '/Users/dev/.gemini/antigravity-cli/agy-quota-capture.sh',
  reason: 'no_statusline' as const
}

const BASE_WATCH_UNCONFIGURED = {
  configured: false,
  enabled: false,
  configPath: '/Users/dev/.gemini/antigravity-cli/watch-sync.json',
  lastSyncedAt: null,
  lastError: null
}

function makeState(overrides: Partial<QuotaState>): QuotaState {
  return {
    snapshot: null,
    snapshotPath: '/Users/dev/.gemini/antigravity-cli/quota-snapshot.json',
    passiveCapture: BASE_PASSIVE_OK,
    watchBridge: BASE_WATCH_UNCONFIGURED,
    refreshing: false,
    cooldownUntil: null,
    lastError: null,
    ...overrides
  }
}

export default defineCheck({
  empty: {
    requests: {
      'quota.get': () =>
        makeState({
          snapshot: null,
          passiveCapture: BASE_PASSIVE_MISSING
        })
    }
  },
  healthy: {
    requests: {
      'quota.get': () =>
        makeState({
          snapshot: {
            email: 'dev@example.com',
            plan_tier: 'Pro',
            model: {
              id: 'gemini-4-neon-high',
              display_name: 'Gemini 4 Neon (High)',
              effort: 'high'
            },
            version: '1.5.20',
            updatedAt: NOW - 120_000,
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
                reset_time: new Date(NOW + 3 * 3600_000).toISOString()
              },
              '3p-weekly': {
                remaining_fraction: 0.9,
                reset_time: new Date(NOW + 6 * 86_400_000).toISOString()
              }
            }
          }
        })
    }
  },
  warningAndCooldown: {
    requests: {
      'quota.get': () =>
        makeState({
          cooldownUntil: NOW + 45_000,
          snapshot: {
            email: 'dev@example.com',
            updatedAt: NOW - 30_000,
            quota: {
              'gemini-5h': {
                remaining_fraction: 0.32,
                reset_time: new Date(NOW + 2 * 3600_000).toISOString()
              },
              'gemini-weekly': {
                remaining_fraction: 0.74,
                reset_time: new Date(NOW + 4 * 86_400_000).toISOString()
              },
              '3p-5h': {
                remaining_fraction: 0.25,
                reset_time: new Date(NOW + 90 * 60_000).toISOString()
              },
              '3p-weekly': {
                remaining_fraction: 0.6,
                reset_time: new Date(NOW + 4 * 86_400_000).toISOString()
              }
            }
          }
        })
    }
  },
  dangerAndError: {
    requests: {
      'quota.get': () =>
        makeState({
          lastError: 'No se encontró "agy" en PATH. Instala Antigravity CLI e inténtalo de nuevo.',
          snapshot: {
            email: 'dev@example.com',
            updatedAt: NOW - 600_000,
            quota: {
              'gemini-5h': {
                remaining_fraction: 0.12,
                reset_time: new Date(NOW + 45 * 60_000).toISOString()
              },
              '3p-5h': {
                remaining_fraction: 0.08,
                reset_time: new Date(NOW + 20 * 60_000).toISOString()
              }
            }
          }
        })
    }
  }
})

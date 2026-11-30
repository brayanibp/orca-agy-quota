export const COOLDOWN_MS = 60_000
export const STATUS_BAR_ITEM_ID = 'agy-quota-bar'
export const PANEL_ID = 'agy-quota-panel'

export interface QuotaBucket {
  remaining_fraction?: number
  remaining_amount?: number
  reset_time?: string
  reset_in_seconds?: number
  disabled?: boolean
}

export interface QuotaModel {
  id?: string
  display_name?: string
  effort?: string
}

export interface QuotaSnapshot {
  email?: string
  plan_tier?: string
  model?: QuotaModel | string | null
  version?: string
  quota: Record<string, QuotaBucket>
  updatedAt: number
}

export type PassiveCaptureReason =
  | 'ok'
  | 'missing_settings'
  | 'no_statusline'
  | 'other_statusline'
  | 'disabled'
  | 'invalid_json'

export interface PassiveCaptureStatus {
  configured: boolean
  settingsPath: string
  scriptPath: string
  reason: PassiveCaptureReason
  command?: string
  enabled?: boolean
  stackWithDefault?: boolean
}

export interface WatchBridgeStatus {
  configured: boolean
  enabled: boolean
  configPath: string
  url?: string
  lastSyncedAt: number | null
  lastError: string | null
}

export interface QuotaState {
  snapshot: QuotaSnapshot | null
  snapshotPath: string
  passiveCapture: PassiveCaptureStatus
  watchBridge: WatchBridgeStatus
  refreshing: boolean
  cooldownUntil: number | null
  lastError: string | null
}

export interface QuotaRefreshResult {
  ok: boolean
  status: 'updated' | 'cooldown' | 'in_flight' | 'error'
  retryAfterMs?: number
  error?: string
  state: QuotaState
}

declare module 'orca' {
  interface PluginRequests {
    'quota.get': {
      input?: Record<string, never>
      output: QuotaState
    }
    'quota.refresh': {
      input?: Record<string, never>
      output: QuotaRefreshResult
    }
  }

  interface PluginPanelEvents {
    'quota.updated': QuotaState
  }
}

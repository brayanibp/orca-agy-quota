export interface KVNamespaceLike {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
}

export interface ScheduledControllerLike {
  cron: string
  scheduledTime: number
}

export interface Env {
  QUOTA_KV: KVNamespaceLike
  SYNC_TOKEN?: string
  READ_TOKEN?: string
  ALERT_THRESHOLDS?: string
  ALERT_ON_RESET?: string
  ALERT_BUCKETS?: string
  PUSHOVER_TOKEN?: string
  PUSHOVER_USER?: string
  PUSHOVER_DEVICE?: string
  PUSHOVER_PRIORITY?: string
  PUSHOVER_SOUND?: string
  NTFY_URL?: string
  NTFY_TOKEN?: string
}

export interface NormalizedBucket {
  remaining_fraction?: number
  reset_time?: string
  disabled?: boolean
}

export interface NormalizedSnapshot {
  quota: Record<string, NormalizedBucket>
  updatedAt: number
  model?: {
    display_name: string
  }
  version?: string
  email?: string
}

export interface BucketAlertState {
  windowKey: string
  notifiedThresholds: number[]
  droppedBelowHighest: boolean
  lowestPercent: number | null
  resetNotifiedFor: string | null
}

export interface AlertState {
  buckets: Record<string, BucketAlertState>
}

export interface StoredState {
  snapshot: NormalizedSnapshot | null
  alertState: AlertState
}

export interface BridgeConfig {
  alertThresholds: number[]
  alertOnReset: boolean
  alertBuckets: string[]
  pushover: {
    token: string
    user: string
    device?: string
    priority: string
    sound?: string
  } | null
  ntfy: {
    url: string
    token?: string
  } | null
}

export type QuotaTone = 'success' | 'warning' | 'danger' | 'neutral'

export interface FormattedBucketView {
  percent: number | null
  remainingFraction: number | null
  resetTime: string | null
  resetInSeconds: number | null
  resetInText: string | null
  resetPassed: boolean
  disabled: boolean
}

export interface QuotaResponseJson {
  status: 'ok' | 'empty'
  gemini5h: number | null
  geminiWeekly: number | null
  claude5h: number | null
  claudeWeekly: number | null
  gemini5hText: string
  geminiWeeklyText: string
  claude5hText: string
  claudeWeeklyText: string
  line1: string
  line2: string
  compact: string
  singleLine: string
  minPercent: number | null
  tone: QuotaTone
  updatedAt: number | null
  updatedAtIso: string | null
  staleMinutes: number | null
  buckets: Record<string, FormattedBucketView>
}

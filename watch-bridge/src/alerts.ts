import {
  formatDurationShort,
  getBucketDisplayLabel,
  getReadableBucketPercent
} from './format.ts'
import type {
  AlertState,
  BridgeConfig,
  BucketAlertState,
  NormalizedSnapshot
} from './types.ts'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface AlertMessage {
  title: string
  message: string
  severity: 'warning' | 'critical' | 'recovery' | 'test'
}

export interface SendAlertResult {
  sent: boolean
  providers: string[]
  errors: string[]
}

const PUSHOVER_API_URL = 'https://api.pushover.net/1/messages.json'

export function hasAnyProvider(config: BridgeConfig): boolean {
  return Boolean(config.pushover || config.ntfy)
}

export function createEmptyAlertState(): AlertState {
  return { buckets: {} }
}

function cloneAlertState(state: AlertState): AlertState {
  const buckets: Record<string, BucketAlertState> = {}
  for (const [key, value] of Object.entries(state.buckets)) {
    buckets[key] = {
      windowKey: value.windowKey,
      notifiedThresholds: [...value.notifiedThresholds],
      droppedBelowHighest: value.droppedBelowHighest,
      lowestPercent: value.lowestPercent,
      resetNotifiedFor: value.resetNotifiedFor
    }
  }
  return { buckets }
}

function ntfyPriorityForSeverity(severity: AlertMessage['severity']): string {
  if (severity === 'critical') return 'high'
  return 'default'
}

function ntfyTagsForSeverity(severity: AlertMessage['severity']): string {
  switch (severity) {
    case 'critical':
      return 'rotating_light'
    case 'warning':
      return 'warning'
    case 'recovery':
      return 'white_check_mark'
    case 'test':
      return 'bell'
  }
}

export async function sendNotification(
  config: BridgeConfig,
  alert: AlertMessage,
  fetchFn: FetchLike = fetch
): Promise<SendAlertResult> {
  const providers: string[] = []
  const errors: string[] = []

  if (config.pushover) {
    try {
      const form = new URLSearchParams()
      form.set('token', config.pushover.token)
      form.set('user', config.pushover.user)
      form.set('title', alert.title)
      form.set('message', alert.message)
      form.set('priority', config.pushover.priority)
      if (config.pushover.priority === '2') {
        form.set('retry', '60')
        form.set('expire', '3600')
      }
      if (config.pushover.device) {
        form.set('device', config.pushover.device)
      }
      if (config.pushover.sound) {
        form.set('sound', config.pushover.sound)
      }

      const res = await fetchFn(PUSHOVER_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
        },
        body: form.toString()
      })
      if (res.ok) {
        providers.push('pushover')
      } else {
        const text = await res.text().catch(() => '')
        errors.push(`pushover HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`)
      }
    } catch (err) {
      errors.push(`pushover error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (config.ntfy) {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: alert.title,
        Priority: ntfyPriorityForSeverity(alert.severity),
        Tags: ntfyTagsForSeverity(alert.severity)
      }
      if (config.ntfy.token) {
        headers.Authorization = `Bearer ${config.ntfy.token}`
      }

      const res = await fetchFn(config.ntfy.url, {
        method: 'POST',
        headers,
        body: alert.message
      })
      if (res.ok) {
        providers.push('ntfy')
      } else {
        const text = await res.text().catch(() => '')
        errors.push(`ntfy HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`)
      }
    } catch (err) {
      errors.push(`ntfy error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    sent: providers.length > 0,
    providers,
    errors
  }
}

export interface AlertEvaluationResult {
  nextAlertState: AlertState
  alertsSent: number
  stateChanged: boolean
  errors: string[]
}

export async function evaluateSnapshotAlerts(
  snapshot: NormalizedSnapshot,
  prevAlertState: AlertState,
  config: BridgeConfig,
  nowMs: number = Date.now(),
  fetchFn: FetchLike = fetch
): Promise<AlertEvaluationResult> {
  const prevSerialized = JSON.stringify(prevAlertState)
  const nextAlertState = cloneAlertState(prevAlertState)
  const errors: string[] = []
  let alertsSent = 0

  const providersConfigured = hasAnyProvider(config)
  const thresholds = config.alertThresholds

  for (const bucketKey of config.alertBuckets) {
    const bucket = snapshot.quota[bucketKey]
    const pct = getReadableBucketPercent(bucket)
    if (!bucket || pct === null) continue

    const label = getBucketDisplayLabel(bucketKey)
    const windowKey = bucket.reset_time ?? '__none__'
    const prev = nextAlertState.buckets[bucketKey]

    let current: BucketAlertState | undefined = prev

    // 1. Check recovery (>= 95%) for a bucket that previously dropped below highest threshold
    if (prev && prev.droppedBelowHighest && pct >= 95) {
      const alreadyNotifiedReset = prev.resetNotifiedFor === prev.windowKey
      if (config.alertOnReset && !alreadyNotifiedReset && providersConfigured) {
        const sendResult = await sendNotification(
          config,
          {
            title: 'AGY Quota reiniciada',
            message: `${label} se recuperó a ${pct}%`,
            severity: 'recovery'
          },
          fetchFn
        )
        errors.push(...sendResult.errors)
        if (sendResult.sent) {
          alertsSent += 1
        }
      }

      current = {
        windowKey,
        notifiedThresholds: [],
        droppedBelowHighest: false,
        lowestPercent: pct,
        resetNotifiedFor: windowKey === prev.windowKey ? windowKey : null
      }
      nextAlertState.buckets[bucketKey] = current
    }

    // 2. Start a clean alert state if this is a brand-new bucket or new reset_time window
    if (!current || current.windowKey !== windowKey) {
      current = {
        windowKey,
        notifiedThresholds: [],
        droppedBelowHighest: false,
        lowestPercent: pct,
        resetNotifiedFor: null
      }
      nextAlertState.buckets[bucketKey] = current
    } else {
      current.lowestPercent =
        current.lowestPercent === null ? pct : Math.min(current.lowestPercent, pct)
    }

    // 3. Evaluate configured thresholds (sorted descending)
    if (thresholds.length === 0) continue

    const crossed = thresholds.filter((t) => pct <= t)
    if (crossed.length === 0) continue

    const unnotified = crossed.filter((t) => !current!.notifiedThresholds.includes(t))
    if (unnotified.length === 0) {
      current.droppedBelowHighest = true
      continue
    }

    // Fire ONE alert for the lowest crossed threshold, marking all crossed thresholds as notified
    const lowestCrossed = unnotified[unnotified.length - 1]
    const severity: AlertMessage['severity'] = lowestCrossed <= 10 ? 'critical' : 'warning'
    let resetSuffix = ''
    if (bucket.reset_time) {
      const resetMs = Date.parse(bucket.reset_time)
      if (Number.isFinite(resetMs) && resetMs > nowMs) {
        resetSuffix = ` · reinicia en ${formatDurationShort(resetMs - nowMs)}`
      }
    }

    const alertMsg: AlertMessage = {
      title: severity === 'critical' ? 'AGY Quota critica' : 'AGY Quota baja',
      message: `${label}: ${pct}% restante (umbral <= ${lowestCrossed}%)${resetSuffix}`,
      severity
    }

    if (providersConfigured) {
      const sendResult = await sendNotification(config, alertMsg, fetchFn)
      errors.push(...sendResult.errors)
      if (sendResult.sent) {
        alertsSent += 1
        const merged = new Set<number>([...current.notifiedThresholds, ...crossed])
        current.notifiedThresholds = Array.from(merged).sort((a, b) => b - a)
        current.droppedBelowHighest = true
      }
    } else {
      const merged = new Set<number>([...current.notifiedThresholds, ...crossed])
      current.notifiedThresholds = Array.from(merged).sort((a, b) => b - a)
      current.droppedBelowHighest = true
    }
  }

  const stateChanged = JSON.stringify(nextAlertState) !== prevSerialized
  return {
    nextAlertState,
    alertsSent,
    stateChanged,
    errors
  }
}

export async function evaluateCronResetAlerts(
  snapshot: NormalizedSnapshot | null,
  prevAlertState: AlertState,
  config: BridgeConfig,
  nowMs: number = Date.now(),
  fetchFn: FetchLike = fetch
): Promise<AlertEvaluationResult> {
  if (!snapshot || !config.alertOnReset || !hasAnyProvider(config)) {
    return {
      nextAlertState: prevAlertState,
      alertsSent: 0,
      stateChanged: false,
      errors: []
    }
  }

  let nextAlertState: AlertState | null = null
  const errors: string[] = []
  let alertsSent = 0

  for (const bucketKey of config.alertBuckets) {
    const bucket = snapshot.quota[bucketKey]
    if (!bucket || bucket.disabled || !bucket.reset_time) continue

    const resetMs = Date.parse(bucket.reset_time)
    if (!Number.isFinite(resetMs) || nowMs < resetMs) continue

    const bState = prevAlertState.buckets[bucketKey]
    if (!bState || !bState.droppedBelowHighest) continue
    if (bState.resetNotifiedFor === bucket.reset_time) continue

    const label = getBucketDisplayLabel(bucketKey)
    const sendResult = await sendNotification(
      config,
      {
        title: 'AGY Quota reiniciada',
        message: `${label} ya cumplió su hora de reinicio`,
        severity: 'recovery'
      },
      fetchFn
    )
    errors.push(...sendResult.errors)

    if (sendResult.sent) {
      alertsSent += 1
      if (!nextAlertState) {
        nextAlertState = cloneAlertState(prevAlertState)
      }
      nextAlertState.buckets[bucketKey] = {
        ...bState,
        notifiedThresholds: [...bState.notifiedThresholds],
        resetNotifiedFor: bucket.reset_time
      }
    }
  }

  return {
    nextAlertState: nextAlertState ?? prevAlertState,
    alertsSent,
    stateChanged: nextAlertState !== null,
    errors
  }
}

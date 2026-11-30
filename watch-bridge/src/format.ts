import type {
  FormattedBucketView,
  NormalizedBucket,
  NormalizedSnapshot,
  QuotaResponseJson,
  QuotaTone
} from './types.ts'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const BUCKET_LABELS: Record<string, string> = {
  'gemini-5h': 'Gemini 5h',
  'gemini-weekly': 'Gemini Semanal',
  '3p-5h': 'Claude/GPT 5h',
  '3p-weekly': 'Claude/GPT Semanal'
}

export function getBucketDisplayLabel(key: string): string {
  return BUCKET_LABELS[key] ?? key
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function clampFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

export function fractionToPercent(fraction: number): number {
  const clamped = clampFraction(fraction)
  if (clamped === null) return 0
  return Math.round(clamped * 100)
}

export function toneForPercent(percent: number | null): QuotaTone {
  if (percent === null || !Number.isFinite(percent)) return 'neutral'
  if (percent >= 50) return 'success'
  if (percent >= 20) return 'warning'
  return 'danger'
}

export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const totalMinutes = Math.floor(ms / 60_000)
  if (totalMinutes < 1) return '<1m'
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  }
  return `${minutes}m`
}

function sanitizeIsoString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return undefined
  return trimmed
}

function sanitizeShortString(raw: unknown, maxLen = 128): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLen)
}

export function validateAndNormalizePayload(
  raw: unknown,
  nowMs: number = Date.now()
): NormalizedSnapshot | null {
  if (!isRecord(raw)) return null
  if (!isRecord(raw.quota)) return null

  const quota: Record<string, NormalizedBucket> = {}
  const entries = Object.entries(raw.quota)
  if (entries.length === 0 || entries.length > 32) return null

  for (const [key, value] of entries) {
    if (FORBIDDEN_KEYS.has(key) || key.length === 0 || key.length > 64) continue
    if (!isRecord(value)) continue

    const bucket: NormalizedBucket = {}
    const fraction = clampFraction(value.remaining_fraction)
    if (fraction !== null) {
      bucket.remaining_fraction = fraction
    }
    const resetTime = sanitizeIsoString(value.reset_time)
    if (resetTime !== undefined) {
      bucket.reset_time = resetTime
    }
    if (typeof value.disabled === 'boolean') {
      bucket.disabled = value.disabled
    }

    if (bucket.remaining_fraction !== undefined || bucket.disabled === true) {
      quota[key] = bucket
    }
  }

  if (Object.keys(quota).length === 0) return null

  let updatedAt = nowMs
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0) {
    updatedAt = Math.round(raw.updatedAt)
  } else if (typeof raw.updatedAt === 'string') {
    const parsed = Date.parse(raw.updatedAt)
    if (Number.isFinite(parsed) && parsed > 0) {
      updatedAt = Math.round(parsed)
    }
  }

  const snapshot: NormalizedSnapshot = {
    quota,
    updatedAt
  }

  if (isRecord(raw.model)) {
    const displayName = sanitizeShortString(raw.model.display_name)
    if (displayName) {
      snapshot.model = { display_name: displayName }
    }
  } else if (typeof raw.model === 'string') {
    const displayName = sanitizeShortString(raw.model)
    if (displayName) {
      snapshot.model = { display_name: displayName }
    }
  }

  const version = sanitizeShortString(raw.version, 64)
  if (version) {
    snapshot.version = version
  }

  const email = sanitizeShortString(raw.email, 160)
  if (email) {
    snapshot.email = email
  }

  return snapshot
}

export function snapshotFingerprint(snapshot: NormalizedSnapshot | null): string {
  if (!snapshot) return 'null'
  const sortedKeys = Object.keys(snapshot.quota).sort()
  const buckets: Record<string, { pct: number | null; reset_time: string | null; disabled: boolean }> = {}
  for (const key of sortedKeys) {
    const b = snapshot.quota[key]
    buckets[key] = {
      pct: b.remaining_fraction !== undefined ? fractionToPercent(b.remaining_fraction) : null,
      reset_time: b.reset_time ?? null,
      disabled: b.disabled === true
    }
  }
  return JSON.stringify({
    buckets,
    model: snapshot.model?.display_name ?? null,
    version: snapshot.version ?? null,
    email: snapshot.email ?? null
  })
}

export function getReadableBucketPercent(bucket: NormalizedBucket | undefined): number | null {
  if (!bucket || bucket.disabled) return null
  const frac = clampFraction(bucket.remaining_fraction)
  if (frac === null) return null
  return fractionToPercent(frac)
}

function formatBucketView(bucket: NormalizedBucket, nowMs: number): FormattedBucketView {
  const disabled = bucket.disabled === true
  const remainingFraction = disabled ? null : clampFraction(bucket.remaining_fraction)
  const percent = remainingFraction !== null ? fractionToPercent(remainingFraction) : null
  const resetTime = bucket.reset_time ?? null

  let resetInSeconds: number | null = null
  let resetInText: string | null = null
  let resetPassed = false

  if (resetTime) {
    const resetMs = Date.parse(resetTime)
    if (Number.isFinite(resetMs)) {
      const diffMs = resetMs - nowMs
      resetPassed = diffMs <= 0
      resetInSeconds = Math.max(0, Math.floor(diffMs / 1000))
      resetInText = resetPassed ? 'reiniciado' : formatDurationShort(diffMs)
    }
  }

  return {
    percent,
    remainingFraction,
    resetTime,
    resetInSeconds,
    resetInText,
    resetPassed,
    disabled
  }
}

function pctText(pct: number | null): string {
  return pct === null ? '--' : `${pct}%`
}

function formatCompactGroup(prefix: string, p5h: number | null, pW: number | null): string | null {
  if (p5h === null && pW === null) return null
  const left = p5h === null ? '--' : String(p5h)
  const right = pW === null ? '--' : String(pW)
  return `${prefix} ${left}/${right}`
}

function formatWatchLine(prefix: string, p5h: number | null, pW: number | null): string {
  const parts: string[] = []
  if (p5h !== null) parts.push(`${p5h}% 5h`)
  if (pW !== null) parts.push(`${pW}% W`)
  if (parts.length === 0) return ''
  return `${prefix} ${parts.join(' • ')}`
}

export function formatQuotaJson(
  snapshot: NormalizedSnapshot | null,
  nowMs: number = Date.now()
): QuotaResponseJson {
  if (!snapshot) {
    return {
      status: 'empty',
      gemini5h: null,
      geminiWeekly: null,
      claude5h: null,
      claudeWeekly: null,
      gemini5hText: '--',
      geminiWeeklyText: '--',
      claude5hText: '--',
      claudeWeeklyText: '--',
      line1: 'AGY sin lectura',
      line2: '',
      compact: 'AGY --',
      singleLine: 'AGY sin lectura',
      minPercent: null,
      tone: 'neutral',
      updatedAt: null,
      updatedAtIso: null,
      staleMinutes: null,
      buckets: {}
    }
  }

  const buckets: Record<string, FormattedBucketView> = {}
  let minPercent: number | null = null

  for (const [key, bucket] of Object.entries(snapshot.quota)) {
    const view = formatBucketView(bucket, nowMs)
    buckets[key] = view
    if (view.percent !== null && (minPercent === null || view.percent < minPercent)) {
      minPercent = view.percent
    }
  }

  const gemini5h = buckets['gemini-5h']?.percent ?? null
  const geminiWeekly = buckets['gemini-weekly']?.percent ?? null
  const claude5h = buckets['3p-5h']?.percent ?? null
  const claudeWeekly = buckets['3p-weekly']?.percent ?? null

  const line1 = formatWatchLine('G ', gemini5h, geminiWeekly)
  const line2 = formatWatchLine('3P', claude5h, claudeWeekly)

  const compactParts = [
    formatCompactGroup('G', gemini5h, geminiWeekly),
    formatCompactGroup('3P', claude5h, claudeWeekly)
  ].filter((part): part is string => part !== null)
  const compact = compactParts.length > 0 ? compactParts.join(' · ') : 'AGY --'

  const singleLineParts: string[] = []
  const geminiSingle = formatWatchLine('Gemini', gemini5h, geminiWeekly)
  if (geminiSingle) singleLineParts.push(geminiSingle)
  const claudeSingle = formatWatchLine('Claude/GPT', claude5h, claudeWeekly)
  if (claudeSingle) singleLineParts.push(claudeSingle)
  const singleLine =
    singleLineParts.length > 0 ? `AGY ${singleLineParts.join('  ')}` : 'AGY sin lectura'

  const staleMinutes = Math.max(0, Math.floor((nowMs - snapshot.updatedAt) / 60_000))

  return {
    status: 'ok',
    gemini5h,
    geminiWeekly,
    claude5h,
    claudeWeekly,
    gemini5hText: pctText(gemini5h),
    geminiWeeklyText: pctText(geminiWeekly),
    claude5hText: pctText(claude5h),
    claudeWeeklyText: pctText(claudeWeekly),
    line1: line1 || (line2 ? line2 : 'AGY sin lectura'),
    line2: line1 ? line2 : '',
    compact,
    singleLine,
    minPercent,
    tone: toneForPercent(minPercent),
    updatedAt: snapshot.updatedAt,
    updatedAtIso: new Date(snapshot.updatedAt).toISOString(),
    staleMinutes,
    buckets
  }
}

function formatTextBucketPart(shortLabel: string, view: FormattedBucketView | undefined): string | null {
  if (!view || view.percent === null) return null
  if (view.resetTime) {
    const resetClause = view.resetPassed
      ? `${shortLabel}, reiniciado`
      : `${shortLabel}, reset ${view.resetInText ?? '0m'}`
    return `${view.percent}% (${resetClause})`
  }
  return `${view.percent}% (${shortLabel})`
}

export function formatQuotaText(
  snapshot: NormalizedSnapshot | null,
  nowMs: number = Date.now()
): string {
  if (!snapshot) {
    return 'AGY Quota\nSin lectura todavía.'
  }

  const formatted = formatQuotaJson(snapshot, nowMs)
  const lines: string[] = ['AGY Quota']

  const geminiParts = [
    formatTextBucketPart('5h', formatted.buckets['gemini-5h']),
    formatTextBucketPart('W', formatted.buckets['gemini-weekly'])
  ].filter((part): part is string => part !== null)
  if (geminiParts.length > 0) {
    lines.push(`Gemini: ${geminiParts.join(' · ')}`)
  }

  const claudeParts = [
    formatTextBucketPart('5h', formatted.buckets['3p-5h']),
    formatTextBucketPart('W', formatted.buckets['3p-weekly'])
  ].filter((part): part is string => part !== null)
  if (claudeParts.length > 0) {
    lines.push(`Claude/GPT: ${claudeParts.join(' · ')}`)
  }

  const ageMs = Math.max(0, nowMs - snapshot.updatedAt)
  const ageText = ageMs < 60_000 ? '<1m' : formatDurationShort(ageMs)
  lines.push(`Actualizado hace ${ageText}`)

  return lines.join('\n')
}

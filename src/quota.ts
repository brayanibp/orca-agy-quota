import type { Tone } from 'orca'
import {
  STATUS_BAR_ITEM_ID,
  type QuotaBucket,
  type QuotaModel,
  type QuotaSnapshot
} from './protocol'

export interface BucketDescriptor {
  key: string
  shortLabel: string
  label: string
  group: 'gemini' | '3p' | 'other'
}

export const GEMINI_BUCKETS: readonly BucketDescriptor[] = [
  { key: 'gemini-5h', shortLabel: '5h', label: 'Ventana 5h', group: 'gemini' },
  { key: 'gemini-weekly', shortLabel: 'W', label: 'Semanal', group: 'gemini' }
]

export const THIRD_PARTY_BUCKETS: readonly BucketDescriptor[] = [
  { key: '3p-5h', shortLabel: '5h', label: 'Ventana 5h', group: '3p' },
  { key: '3p-weekly', shortLabel: 'W', label: 'Semanal', group: '3p' }
]

export const KNOWN_BUCKET_KEYS = new Set<string>([
  ...GEMINI_BUCKETS.map((b) => b.key),
  ...THIRD_PARTY_BUCKETS.map((b) => b.key)
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function clampFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

export function fractionToRemainingPct(fraction: number): number {
  const clamped = clampFraction(fraction)
  if (clamped === null) return 0
  return Math.round(clamped * 100)
}

export function fractionToUsedPct(fraction: number): number {
  return 100 - fractionToRemainingPct(fraction)
}

export function toneForFraction(fraction: number | null): Tone {
  if (fraction === null || !Number.isFinite(fraction)) return 'neutral'
  if (fraction >= 0.5) return 'success'
  if (fraction >= 0.2) return 'warning'
  return 'danger'
}

function parseBucket(raw: unknown): QuotaBucket | null {
  if (!isRecord(raw)) return null
  const bucket: QuotaBucket = {}
  const fraction = clampFraction(raw.remaining_fraction)
  if (fraction !== null) bucket.remaining_fraction = fraction
  if (typeof raw.remaining_amount === 'number' && Number.isFinite(raw.remaining_amount)) {
    bucket.remaining_amount = raw.remaining_amount
  }
  if (typeof raw.reset_time === 'string' && raw.reset_time.trim().length > 0) {
    bucket.reset_time = raw.reset_time.trim()
  }
  if (typeof raw.reset_in_seconds === 'number' && Number.isFinite(raw.reset_in_seconds)) {
    bucket.reset_in_seconds = raw.reset_in_seconds
  }
  if (typeof raw.disabled === 'boolean') {
    bucket.disabled = raw.disabled
  }
  return bucket
}

function parseModel(raw: unknown): QuotaModel | string | null | undefined {
  if (raw === null) return null
  if (typeof raw === 'string') return raw
  if (!isRecord(raw)) return undefined
  const model: QuotaModel = {}
  if (typeof raw.id === 'string') model.id = raw.id
  if (typeof raw.display_name === 'string') model.display_name = raw.display_name
  if (typeof raw.effort === 'string') model.effort = raw.effort
  return Object.keys(model).length > 0 ? model : undefined
}

export function parseQuotaSnapshot(
  raw: unknown,
  fallbackUpdatedAt?: number
): QuotaSnapshot | null {
  if (!isRecord(raw)) return null
  if (!isRecord(raw.quota)) return null

  const quota: Record<string, QuotaBucket> = {}
  for (const [key, value] of Object.entries(raw.quota)) {
    const parsed = parseBucket(value)
    if (parsed) quota[key] = parsed
  }

  let updatedAt: number | null = null
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) {
    updatedAt = raw.updatedAt
  } else if (typeof raw.updatedAt === 'string') {
    const parsedTime = Date.parse(raw.updatedAt)
    if (Number.isFinite(parsedTime)) updatedAt = parsedTime
  }
  if (updatedAt === null) {
    updatedAt =
      typeof fallbackUpdatedAt === 'number' && Number.isFinite(fallbackUpdatedAt)
        ? fallbackUpdatedAt
        : Date.now()
  }

  const snapshot: QuotaSnapshot = {
    quota,
    updatedAt
  }
  if (typeof raw.email === 'string' && raw.email.trim().length > 0) {
    snapshot.email = raw.email.trim()
  }
  if (typeof raw.plan_tier === 'string' && raw.plan_tier.trim().length > 0) {
    snapshot.plan_tier = raw.plan_tier.trim()
  }
  const model = parseModel(raw.model)
  if (model !== undefined) {
    snapshot.model = model
  }
  if (typeof raw.version === 'string' && raw.version.trim().length > 0) {
    snapshot.version = raw.version.trim()
  }

  return snapshot
}

export function getModelDisplayName(model: QuotaSnapshot['model']): string | null {
  if (!model) return null
  if (typeof model === 'string') return model.trim() || null
  const label = model.display_name?.trim() || model.id?.trim() || null
  return label
}

export function parseResetTimeMs(bucket: QuotaBucket, updatedAt?: number): number | null {
  if (bucket.reset_time) {
    const parsed = Date.parse(bucket.reset_time)
    if (Number.isFinite(parsed)) return parsed
  }
  if (
    typeof bucket.reset_in_seconds === 'number' &&
    Number.isFinite(bucket.reset_in_seconds) &&
    bucket.reset_in_seconds >= 0 &&
    typeof updatedAt === 'number' &&
    Number.isFinite(updatedAt)
  ) {
    return updatedAt + Math.round(bucket.reset_in_seconds * 1000)
  }
  return null
}

export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'ahora'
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

function getReadableFraction(bucket: QuotaBucket | undefined): number | null {
  if (!bucket || bucket.disabled) return null
  return clampFraction(bucket.remaining_fraction)
}

export function computeLowestFraction(snapshot: QuotaSnapshot | null): number | null {
  if (!snapshot) return null
  let lowest: number | null = null
  for (const bucket of Object.values(snapshot.quota)) {
    const frac = getReadableFraction(bucket)
    if (frac === null) continue
    if (lowest === null || frac < lowest) {
      lowest = frac
    }
  }
  return lowest
}

export function computeTone(snapshot: QuotaSnapshot | null): Tone {
  return toneForFraction(computeLowestFraction(snapshot))
}

function formatGroupSegment(
  prefix: string,
  descriptors: readonly BucketDescriptor[],
  quota: Record<string, QuotaBucket>
): string | null {
  const parts: string[] = []
  for (const desc of descriptors) {
    const frac = getReadableFraction(quota[desc.key])
    if (frac === null) continue
    parts.push(`${fractionToRemainingPct(frac)}% ${desc.shortLabel}`)
  }
  if (parts.length === 0) return null
  return `${prefix} ${parts.join(' • ')}`
}

export function formatStatusBarText(snapshot: QuotaSnapshot | null): string {
  if (!snapshot) return 'AGY sin lectura'

  const groups: string[] = []
  const gemini = formatGroupSegment('Gemini', GEMINI_BUCKETS, snapshot.quota)
  if (gemini) groups.push(gemini)

  const thirdParty = formatGroupSegment('Claude/GPT', THIRD_PARTY_BUCKETS, snapshot.quota)
  if (thirdParty) groups.push(thirdParty)

  if (groups.length > 0) {
    return `AGY ${groups.join('  ')}`
  }

  // Fallback for unexpected/future bucket keys
  const extraParts: string[] = []
  for (const [key, bucket] of Object.entries(snapshot.quota)) {
    if (KNOWN_BUCKET_KEYS.has(key)) continue
    const frac = getReadableFraction(bucket)
    if (frac === null) continue
    extraParts.push(`${key} ${fractionToRemainingPct(frac)}%`)
  }
  if (extraParts.length > 0) {
    return `AGY ${extraParts.join(' • ')}`
  }

  return 'AGY sin lectura'
}

const MAX_TOOLTIP_LENGTH = 256

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatCompactDateTime(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ''
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function truncateTooltip(text: string): string {
  if (text.length <= MAX_TOOLTIP_LENGTH) return text
  return `${text.slice(0, MAX_TOOLTIP_LENGTH - 1)}…`
}

export function formatStatusBarTooltip(
  snapshot: QuotaSnapshot | null,
  nowMs: number = Date.now()
): string {
  if (!snapshot || computeLowestFraction(snapshot) === null) {
    return truncateTooltip(
      [
        'AGY Quota — sin lectura todavía',
        'Usa agy con statusLine o pulsa Refrescar en el panel AGY Quota.',
        'Clic: alternar panel lateral (sin refrescar).'
      ].join('\n')
    )
  }

  const lines: string[] = []
  const account = snapshot.email
    ? snapshot.plan_tier
      ? `${snapshot.email} (${snapshot.plan_tier})`
      : snapshot.email
    : 'AGY Quota'
  lines.push(account)

  const orderedEntries: Array<{ label: string; bucket: QuotaBucket }> = []
  for (const desc of GEMINI_BUCKETS) {
    const b = snapshot.quota[desc.key]
    if (b && !b.disabled && clampFraction(b.remaining_fraction) !== null) {
      orderedEntries.push({ label: `Gemini ${desc.shortLabel}`, bucket: b })
    }
  }
  for (const desc of THIRD_PARTY_BUCKETS) {
    const b = snapshot.quota[desc.key]
    if (b && !b.disabled && clampFraction(b.remaining_fraction) !== null) {
      orderedEntries.push({ label: `Claude/GPT ${desc.shortLabel}`, bucket: b })
    }
  }
  for (const [key, b] of Object.entries(snapshot.quota)) {
    if (KNOWN_BUCKET_KEYS.has(key)) continue
    if (!b.disabled && clampFraction(b.remaining_fraction) !== null) {
      orderedEntries.push({ label: key, bucket: b })
    }
  }

  for (const { label, bucket } of orderedEntries) {
    const frac = clampFraction(bucket.remaining_fraction)!
    const rem = fractionToRemainingPct(frac)
    const used = fractionToUsedPct(frac)
    const resetMs = parseResetTimeMs(bucket, snapshot.updatedAt)
    const resetSuffix =
      resetMs !== null
        ? ` · ${formatCompactDateTime(resetMs)} (${
            resetMs > nowMs ? `en ${formatDurationShort(resetMs - nowMs)}` : 'vencido'
          })`
        : ''
    lines.push(`${label}: ${rem}% (${used}% usado)${resetSuffix}`)
  }

  const ageMs = Math.max(0, nowMs - snapshot.updatedAt)
  lines.push(`Act: ${formatCompactDateTime(snapshot.updatedAt)} (hace ${formatDurationShort(ageMs)})`)

  return truncateTooltip(lines.join('\n'))
}

export function buildStatusBarPayload(
  snapshot: QuotaSnapshot | null,
  nowMs: number = Date.now()
) {
  return {
    id: STATUS_BAR_ITEM_ID,
    icon: 'gauge' as const,
    text: formatStatusBarText(snapshot),
    tone: computeTone(snapshot),
    tooltip: formatStatusBarTooltip(snapshot, nowMs)
  }
}

export function getExtraBuckets(
  snapshot: QuotaSnapshot | null
): Array<{ key: string; bucket: QuotaBucket }> {
  if (!snapshot) return []
  return Object.entries(snapshot.quota)
    .filter(([key, bucket]) => !KNOWN_BUCKET_KEYS.has(key) && !bucket.disabled)
    .map(([key, bucket]) => ({ key, bucket }))
}

import type { BridgeConfig, Env } from './types.ts'

export const DEFAULT_ALERT_THRESHOLDS: readonly number[] = [20, 10]
export const DEFAULT_ALERT_BUCKETS: readonly string[] = [
  'gemini-5h',
  'gemini-weekly',
  '3p-5h',
  '3p-weekly'
]

export function parseAlertThresholds(raw: string | undefined): number[] {
  if (raw === undefined) {
    return [...DEFAULT_ALERT_THRESHOLDS]
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    return []
  }
  const unique = new Set<number>()
  for (const part of trimmed.split(',')) {
    const token = part.trim()
    if (!/^\d+$/.test(token)) continue
    const value = Number.parseInt(token, 10)
    if (Number.isInteger(value) && value >= 1 && value <= 99) {
      unique.add(value)
    }
  }
  return Array.from(unique).sort((a, b) => b - a)
}

export function parseBooleanVar(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) return defaultValue
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return defaultValue
  if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
    return true
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
    return false
  }
  return defaultValue
}

export function parseAlertBuckets(raw: string | undefined): string[] {
  if (raw === undefined) {
    return [...DEFAULT_ALERT_BUCKETS]
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    return []
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of trimmed.split(',')) {
    const key = part.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(key)
  }
  return result
}

function parsePushoverPriority(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (trimmed === '-2' || trimmed === '-1' || trimmed === '0' || trimmed === '1' || trimmed === '2') {
    return trimmed
  }
  return '0'
}

function parseHttpUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

export function parseBridgeConfig(env: Env): BridgeConfig {
  const pushoverToken = env.PUSHOVER_TOKEN?.trim() || ''
  const pushoverUser = env.PUSHOVER_USER?.trim() || ''
  const pushover =
    pushoverToken && pushoverUser
      ? {
          token: pushoverToken,
          user: pushoverUser,
          device: env.PUSHOVER_DEVICE?.trim() || undefined,
          priority: parsePushoverPriority(env.PUSHOVER_PRIORITY),
          sound: env.PUSHOVER_SOUND?.trim() || undefined
        }
      : null

  const ntfyUrl = parseHttpUrl(env.NTFY_URL)
  const ntfy = ntfyUrl
    ? {
        url: ntfyUrl,
        token: env.NTFY_TOKEN?.trim() || undefined
      }
    : null

  return {
    alertThresholds: parseAlertThresholds(env.ALERT_THRESHOLDS),
    alertOnReset: parseBooleanVar(env.ALERT_ON_RESET, true),
    alertBuckets: parseAlertBuckets(env.ALERT_BUCKETS),
    pushover,
    ntfy
  }
}

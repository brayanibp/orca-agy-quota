import type { Env } from './types.ts'

const encoder = new TextEncoder()

export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b))
  ])
  const bytesA = new Uint8Array(hashA)
  const bytesB = new Uint8Array(hashB)
  let diff = bytesA.length ^ bytesB.length
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i]
  }
  return diff === 0
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1] : null
}

export function extractReadToken(request: Request): string | null {
  const bearer = extractBearerToken(request)
  if (bearer) return bearer

  const apiHeader = request.headers.get('X-API-Token')?.trim()
  if (apiHeader) return apiHeader

  try {
    const url = new URL(request.url)
    const queryToken = url.searchParams.get('token')?.trim()
    if (queryToken) return queryToken
  } catch {
    return null
  }
  return null
}

export type AuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string }

export async function verifySyncAuth(request: Request, env: Env): Promise<AuthResult> {
  const expected = env.SYNC_TOKEN?.trim()
  if (!expected) {
    return { ok: false, status: 503, error: 'SYNC_TOKEN is not configured' }
  }
  const provided = extractBearerToken(request)
  if (!provided) {
    return { ok: false, status: 401, error: 'Unauthorized' }
  }
  const valid = await constantTimeEqual(provided, expected)
  if (!valid) {
    return { ok: false, status: 401, error: 'Unauthorized' }
  }
  return { ok: true }
}

export async function verifyReadAuth(request: Request, env: Env): Promise<AuthResult> {
  const expected = env.READ_TOKEN?.trim() || env.SYNC_TOKEN?.trim()
  if (!expected) {
    return { ok: false, status: 503, error: 'Read authentication token is not configured' }
  }
  const provided = extractReadToken(request)
  if (!provided) {
    return { ok: false, status: 401, error: 'Unauthorized' }
  }
  const valid = await constantTimeEqual(provided, expected)
  if (!valid) {
    return { ok: false, status: 401, error: 'Unauthorized' }
  }
  return { ok: true }
}

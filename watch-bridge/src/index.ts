import {
  createEmptyAlertState,
  evaluateCronResetAlerts,
  evaluateSnapshotAlerts,
  hasAnyProvider,
  sendNotification,
  type FetchLike
} from './alerts.ts'
import { verifyReadAuth, verifySyncAuth } from './auth.ts'
import { parseBridgeConfig } from './config.ts'
import {
  formatQuotaJson,
  formatQuotaText,
  snapshotFingerprint,
  validateAndNormalizePayload
} from './format.ts'
import type {
  Env,
  ExecutionContextLike,
  KVNamespaceLike,
  ScheduledControllerLike,
  StoredState
} from './types.ts'

export const STATE_KV_KEY = 'state_v1'
export const SERVICE_NAME = 'agy-quota-watch-bridge'

export interface HandlerOptions {
  nowMs?: () => number
  fetchFn?: FetchLike
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  })
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  })
}

function parseStoredState(raw: string | null): StoredState {
  if (!raw) {
    return { snapshot: null, alertState: createEmptyAlertState() }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredState>
    const alertBuckets =
      parsed &&
      typeof parsed === 'object' &&
      parsed.alertState &&
      typeof parsed.alertState === 'object' &&
      parsed.alertState.buckets &&
      typeof parsed.alertState.buckets === 'object'
        ? parsed.alertState.buckets
        : {}
    const snapshot =
      parsed && typeof parsed === 'object' && parsed.snapshot && typeof parsed.snapshot === 'object'
        ? parsed.snapshot
        : null
    return {
      snapshot,
      alertState: { buckets: alertBuckets }
    }
  } catch {
    return { snapshot: null, alertState: createEmptyAlertState() }
  }
}

async function readState(kv: KVNamespaceLike): Promise<StoredState> {
  const raw = await kv.get(STATE_KV_KEY)
  return parseStoredState(raw)
}

async function writeState(kv: KVNamespaceLike, state: StoredState): Promise<void> {
  await kv.put(STATE_KV_KEY, JSON.stringify(state))
}

export async function handleFetch(
  request: Request,
  env: Env,
  options: HandlerOptions = {}
): Promise<Response> {
  const nowMs = (options.nowMs ?? Date.now)()
  const fetchFn = options.fetchFn ?? fetch
  const url = new URL(request.url)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  const method = request.method.toUpperCase()

  if (pathname === '/health') {
    if (method !== 'GET' && method !== 'HEAD') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405)
    }
    return jsonResponse({ ok: true, service: SERVICE_NAME }, 200)
  }

  if (pathname === '/quota') {
    if (method === 'GET') {
      const auth = await verifyReadAuth(request, env)
      if (!auth.ok) {
        return jsonResponse({ ok: false, error: auth.error }, auth.status)
      }

      const stored = await readState(env.QUOTA_KV)
      const format = url.searchParams.get('format')?.trim().toLowerCase()
      if (format === 'text') {
        return textResponse(formatQuotaText(stored.snapshot, nowMs), 200)
      }
      return jsonResponse(formatQuotaJson(stored.snapshot, nowMs), 200)
    }

    if (method === 'POST') {
      const auth = await verifySyncAuth(request, env)
      if (!auth.ok) {
        return jsonResponse({ ok: false, error: auth.error }, auth.status)
      }

      let rawBody: unknown
      try {
        rawBody = await request.json()
      } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400)
      }

      const normalized = validateAndNormalizePayload(rawBody, nowMs)
      if (!normalized) {
        return jsonResponse(
          { ok: false, error: 'Invalid quota payload: expected non-empty quota object' },
          400
        )
      }

      const stored = await readState(env.QUOTA_KV)
      const config = parseBridgeConfig(env)

      const prevFingerprint = snapshotFingerprint(stored.snapshot)
      const nextFingerprint = snapshotFingerprint(normalized)
      const snapshotChanged = prevFingerprint !== nextFingerprint

      const alertEval = await evaluateSnapshotAlerts(
        normalized,
        stored.alertState,
        config,
        nowMs,
        fetchFn
      )

      const changed = snapshotChanged || alertEval.stateChanged
      if (changed) {
        const nextState: StoredState = {
          snapshot: normalized,
          alertState: alertEval.nextAlertState
        }
        await writeState(env.QUOTA_KV, nextState)
      }

      return jsonResponse(
        {
          ok: true,
          changed,
          alertsSent: alertEval.alertsSent
        },
        200
      )
    }

    return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405)
  }

  if (pathname === '/test-alert') {
    if (method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405)
    }

    const auth = await verifySyncAuth(request, env)
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.error }, auth.status)
    }

    const config = parseBridgeConfig(env)
    if (!hasAnyProvider(config)) {
      return jsonResponse(
        {
          ok: false,
          error:
            'No notification provider configured. Set PUSHOVER_TOKEN + PUSHOVER_USER or NTFY_URL.'
        },
        400
      )
    }

    const result = await sendNotification(
      config,
      {
        title: 'AGY Quota prueba',
        message: 'Notificación de prueba desde agy-quota-watch-bridge.',
        severity: 'test'
      },
      fetchFn
    )

    if (!result.sent) {
      return jsonResponse(
        {
          ok: false,
          providers: result.providers,
          errors: result.errors
        },
        502
      )
    }

    return jsonResponse(
      {
        ok: true,
        providers: result.providers,
        ...(result.errors.length > 0 ? { warnings: result.errors } : {})
      },
      200
    )
  }

  return jsonResponse({ ok: false, error: 'Not Found' }, 404)
}

export async function handleScheduled(
  _controller: ScheduledControllerLike,
  env: Env,
  options: HandlerOptions = {}
): Promise<{ alertsSent: number; kvWritten: boolean }> {
  const nowMs = (options.nowMs ?? Date.now)()
  const fetchFn = options.fetchFn ?? fetch

  const stored = await readState(env.QUOTA_KV)
  const config = parseBridgeConfig(env)

  const evalResult = await evaluateCronResetAlerts(
    stored.snapshot,
    stored.alertState,
    config,
    nowMs,
    fetchFn
  )

  if (evalResult.stateChanged) {
    await writeState(env.QUOTA_KV, {
      snapshot: stored.snapshot,
      alertState: evalResult.nextAlertState
    })
    return { alertsSent: evalResult.alertsSent, kvWritten: true }
  }

  return { alertsSent: evalResult.alertsSent, kvWritten: false }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContextLike): Promise<Response> {
    return handleFetch(request, env)
  },

  async scheduled(
    controller: ScheduledControllerLike,
    env: Env,
    ctx: ExecutionContextLike
  ): Promise<void> {
    ctx.waitUntil(handleScheduled(controller, env))
  }
}

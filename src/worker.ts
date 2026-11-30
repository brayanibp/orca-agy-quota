import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  COOLDOWN_MS,
  type PassiveCaptureStatus,
  type QuotaRefreshResult,
  type QuotaSnapshot,
  type QuotaState,
  type WatchBridgeStatus
} from './protocol'
import { buildStatusBarPayload, formatStatusBarText, parseQuotaSnapshot } from './quota'

const CAPTURE_SCRIPT_BASENAME = 'agy-quota-capture.sh'
const WATCH_SYNC_SCRIPT_BASENAME = 'sync-watch-bridge.py'
const DEFAULT_PROBE_TIMEOUT_SECONDS = 10
const WATCH_DEBOUNCE_MS = 100
const MAX_STDIO_BYTES = 16_384

interface WorkerRuntime {
  orca: OrcaWorkerApi
  snapshotPath: string
  settingsPath: string
  scriptPath: string
  probeScriptPath: string
  watchConfigPath: string
  watchStatePath: string
  watchSyncScriptPath: string
  pythonBin: string
  cooldownMs: number
  probeTimeoutSeconds: number
  snapshot: QuotaSnapshot | null
  passiveCapture: PassiveCaptureStatus
  watchBridge: WatchBridgeStatus
  refreshing: boolean
  cooldownUntil: number | null
  lastError: string | null
  activeChild: ChildProcess | null
  activeSyncChild: ChildProcess | null
  watcher: fs.FSWatcher | null
  watchedPath: string | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  lastStatusKey: string | null
  lastObservedSnapshotKey: string | null
  disposed: boolean
}

let runtime: WorkerRuntime | null = null

function resolveDefaultAgyDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli')
}

export function resolveSnapshotPath(): string {
  const override = process.env.AGY_QUOTA_SNAPSHOT_PATH?.trim()
  if (override) return path.resolve(override)
  return path.join(resolveDefaultAgyDir(), 'quota-snapshot.json')
}

export function resolveSettingsPath(): string {
  const override = process.env.AGY_QUOTA_SETTINGS_PATH?.trim()
  if (override) return path.resolve(override)
  return path.join(resolveDefaultAgyDir(), 'settings.json')
}

function resolveCaptureScriptPath(): string {
  return path.join(resolveDefaultAgyDir(), CAPTURE_SCRIPT_BASENAME)
}

function resolveProbeScriptPath(): string {
  const override = process.env.AGY_QUOTA_PROBE_SCRIPT?.trim()
  if (override) return path.resolve(override)
  const workerDir = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(workerDir, '..', 'scripts', 'probe-quota.py')
}

export function resolveWatchConfigPath(): string {
  const override = process.env.AGY_WATCH_SYNC_CONFIG?.trim()
  if (override) return path.resolve(override)
  return path.join(resolveDefaultAgyDir(), 'watch-sync.json')
}

export function resolveWatchStatePath(): string {
  const override = process.env.AGY_WATCH_SYNC_STATE?.trim()
  if (override) return path.resolve(override)
  return path.join(resolveDefaultAgyDir(), '.watch-sync-state.json')
}

function resolveWatchSyncScriptPath(): string {
  const override = process.env.AGY_WATCH_SYNC_SCRIPT?.trim()
  if (override) return path.resolve(override)
  const workerDir = path.dirname(fileURLToPath(import.meta.url))
  const bundled = path.resolve(workerDir, '..', 'scripts', WATCH_SYNC_SCRIPT_BASENAME)
  if (fs.existsSync(bundled)) return bundled
  return path.join(resolveDefaultAgyDir(), WATCH_SYNC_SCRIPT_BASENAME)
}

function resolveCooldownMs(): number {
  const raw = process.env.AGY_QUOTA_COOLDOWN_MS?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return COOLDOWN_MS
}

function resolveProbeTimeoutSeconds(): number {
  const raw = process.env.AGY_QUOTA_PROBE_TIMEOUT_S?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 60) return parsed
  }
  return DEFAULT_PROBE_TIMEOUT_SECONDS
}

export function readSnapshotFromDisk(snapshotPath: string): QuotaSnapshot | null {
  try {
    const stat = fs.statSync(snapshotPath)
    const rawText = fs.readFileSync(snapshotPath, 'utf8')
    const parsed = JSON.parse(rawText) as unknown
    return parseQuotaSnapshot(parsed, stat.mtimeMs)
  } catch {
    return null
  }
}

export function inspectPassiveCapture(
  settingsPath: string,
  scriptPath: string
): PassiveCaptureStatus {
  const base = {
    settingsPath,
    scriptPath
  }
  if (!fs.existsSync(settingsPath)) {
    return {
      ...base,
      configured: false,
      reason: 'missing_settings'
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  } catch {
    return {
      ...base,
      configured: false,
      reason: 'invalid_json'
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ...base,
      configured: false,
      reason: 'invalid_json'
    }
  }

  const settings = parsed as Record<string, unknown>
  const statusLine = settings.statusLine
  if (typeof statusLine !== 'object' || statusLine === null || Array.isArray(statusLine)) {
    return {
      ...base,
      configured: false,
      reason: 'no_statusline'
    }
  }

  const sl = statusLine as Record<string, unknown>
  const command = typeof sl.command === 'string' ? sl.command.trim() : ''
  if (!command) {
    return {
      ...base,
      configured: false,
      reason: 'no_statusline'
    }
  }

  const enabled = sl.enabled !== false
  const stackWithDefault = sl.stack_with_default === true
  const matchesOurScript =
    command.includes(CAPTURE_SCRIPT_BASENAME) ||
    path.resolve(command.replace(/^~(?=\/|$)/, os.homedir())) === path.resolve(scriptPath)

  if (!matchesOurScript) {
    return {
      ...base,
      configured: false,
      reason: 'other_statusline',
      command,
      enabled,
      stackWithDefault
    }
  }

  if (!enabled) {
    return {
      ...base,
      configured: false,
      reason: 'disabled',
      command,
      enabled: false,
      stackWithDefault
    }
  }

  return {
    ...base,
    configured: true,
    reason: 'ok',
    command,
    enabled: true,
    stackWithDefault
  }
}

export function inspectWatchBridge(
  configPath: string,
  statePath: string
): WatchBridgeStatus {
  const base: WatchBridgeStatus = {
    configured: false,
    enabled: false,
    configPath,
    lastSyncedAt: null,
    lastError: null
  }

  if (!fs.existsSync(configPath)) {
    return base
  }

  let parsedConfig: unknown
  try {
    parsedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    return base
  }

  if (typeof parsedConfig !== 'object' || parsedConfig === null || Array.isArray(parsedConfig)) {
    return base
  }

  const cfg = parsedConfig as Record<string, unknown>
  const rawUrl = typeof cfg.url === 'string' ? cfg.url.trim() : ''
  const rawToken = typeof cfg.token === 'string' ? cfg.token.trim() : ''

  let safeOrigin: string | undefined
  if (rawUrl) {
    try {
      const u = new URL(rawUrl)
      if (u.protocol === 'https:' || u.protocol === 'http:') {
        safeOrigin = u.origin
      }
    } catch {
      safeOrigin = undefined
    }
  }

  const configured = Boolean(safeOrigin && rawToken)
  const enabled = configured && cfg.enabled === true

  let lastSyncedAt: number | null = null
  let lastError: string | null = null
  if (fs.existsSync(statePath)) {
    try {
      const parsedState = JSON.parse(fs.readFileSync(statePath, 'utf8')) as unknown
      if (typeof parsedState === 'object' && parsedState !== null && !Array.isArray(parsedState)) {
        const st = parsedState as Record<string, unknown>
        if (typeof st.lastSyncedAt === 'number' && Number.isFinite(st.lastSyncedAt)) {
          lastSyncedAt = st.lastSyncedAt
        }
        if (typeof st.lastError === 'string' && st.lastError.trim().length > 0) {
          lastError = st.lastError.trim()
        }
      }
    } catch {
      // ignore invalid state file
    }
  }

  return {
    configured,
    enabled,
    configPath,
    ...(safeOrigin ? { url: safeOrigin } : {}),
    lastSyncedAt,
    lastError
  }
}

function snapshotChangeKey(snapshot: QuotaSnapshot | null): string | null {
  if (!snapshot) return null
  return JSON.stringify({
    updatedAt: snapshot.updatedAt,
    quota: snapshot.quota
  })
}

function triggerWatchBridgeSync(rt: WorkerRuntime): void {
  if (rt.disposed) return
  if (!rt.snapshot) return
  if (!rt.watchBridge.configured || !rt.watchBridge.enabled) return
  if (rt.activeSyncChild) return
  if (!fs.existsSync(rt.watchSyncScriptPath)) return

  const args = [
    rt.watchSyncScriptPath,
    '--config',
    rt.watchConfigPath,
    '--snapshot',
    rt.snapshotPath,
    '--state',
    rt.watchStatePath
  ]

  try {
    const child = spawn(rt.pythonBin, args, {
      stdio: 'ignore',
      env: process.env
    })
    rt.activeSyncChild = child

    const done = () => {
      if (rt.activeSyncChild === child) {
        rt.activeSyncChild = null
      }
      if (rt.disposed) return
      rt.watchBridge = inspectWatchBridge(rt.watchConfigPath, rt.watchStatePath)
      broadcastState(rt)
    }

    child.on('error', done)
    child.on('close', done)
  } catch {
    // Watch bridge sync is strictly best-effort and non-blocking
  }
}

function getStateSnapshot(rt: WorkerRuntime): QuotaState {
  const now = Date.now()
  const cooldownUntil = rt.cooldownUntil !== null && rt.cooldownUntil > now ? rt.cooldownUntil : null
  return {
    snapshot: rt.snapshot,
    snapshotPath: rt.snapshotPath,
    passiveCapture: rt.passiveCapture,
    watchBridge: rt.watchBridge,
    refreshing: rt.refreshing,
    cooldownUntil,
    lastError: rt.lastError
  }
}

async function syncStatusBar(rt: WorkerRuntime, force = false): Promise<void> {
  if (rt.disposed) return
  const payload = buildStatusBarPayload(rt.snapshot)
  const key = JSON.stringify({
    text: payload.text,
    tone: payload.tone,
    updatedAt: rt.snapshot?.updatedAt ?? null
  })
  if (!force && key === rt.lastStatusKey) return
  rt.lastStatusKey = key
  try {
    await rt.orca.host.call('statusBar.update', payload)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    rt.orca.log(`statusBar.update skipped: ${msg}`)
  }
}

function broadcastState(rt: WorkerRuntime): void {
  if (rt.disposed) return
  try {
    rt.orca.panels.post('quota.updated', getStateSnapshot(rt))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    rt.orca.log(`panels.post failed: ${msg}`)
  }
}

async function refreshFromDisk(
  rt: WorkerRuntime,
  forceStatusBar = false,
  allowWatchSync = false
): Promise<void> {
  if (rt.disposed) return
  rt.snapshot = readSnapshotFromDisk(rt.snapshotPath)
  rt.passiveCapture = inspectPassiveCapture(rt.settingsPath, rt.scriptPath)
  rt.watchBridge = inspectWatchBridge(rt.watchConfigPath, rt.watchStatePath)
  await syncStatusBar(rt, forceStatusBar)
  broadcastState(rt)

  const nextSnapshotKey = snapshotChangeKey(rt.snapshot)
  if (allowWatchSync && nextSnapshotKey && nextSnapshotKey !== rt.lastObservedSnapshotKey) {
    rt.lastObservedSnapshotKey = nextSnapshotKey
    triggerWatchBridgeSync(rt)
  } else if (nextSnapshotKey !== rt.lastObservedSnapshotKey) {
    rt.lastObservedSnapshotKey = nextSnapshotKey
  }
}

function findExistingWatchTarget(targetDir: string): string | null {
  let current = path.resolve(targetDir)
  while (true) {
    if (fs.existsSync(current)) return current
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function closeWatcher(rt: WorkerRuntime): void {
  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
    rt.debounceTimer = null
  }
  if (rt.watcher) {
    try {
      rt.watcher.close()
    } catch {
      // ignore close errors
    }
    rt.watcher = null
    rt.watchedPath = null
  }
}

function attachWatcher(rt: WorkerRuntime): void {
  if (rt.disposed) return
  const desiredDir = path.dirname(rt.snapshotPath)
  const watchTarget = findExistingWatchTarget(desiredDir)
  if (!watchTarget) return
  if (rt.watcher && rt.watchedPath === watchTarget) return

  closeWatcher(rt)

  const snapshotBase = path.basename(rt.snapshotPath)
  const settingsBase = path.basename(rt.settingsPath)
  const watchConfigBase = path.basename(rt.watchConfigPath)
  const watchStateBase = path.basename(rt.watchStatePath)
  const watchingExactDir = path.resolve(watchTarget) === path.resolve(desiredDir)

  try {
    const watcher = fs.watch(watchTarget, { persistent: false }, (_eventType, filename) => {
      if (rt.disposed) return
      const name = typeof filename === 'string' ? filename : null

      if (!watchingExactDir) {
        if (fs.existsSync(desiredDir)) {
          attachWatcher(rt)
          scheduleDiskReload(rt)
        }
        return
      }

      if (
        name &&
        name !== snapshotBase &&
        name !== settingsBase &&
        name !== watchConfigBase &&
        name !== watchStateBase
      ) {
        return
      }
      scheduleDiskReload(rt)
    })

    watcher.on('error', (err) => {
      rt.orca.log(`fs.watch error on ${watchTarget}: ${err.message}`)
      closeWatcher(rt)
    })

    rt.watcher = watcher
    rt.watchedPath = watchTarget
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    rt.orca.log(`Could not watch ${watchTarget}: ${msg}`)
  }
}

function scheduleDiskReload(rt: WorkerRuntime): void {
  if (rt.disposed) return
  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
  }
  rt.debounceTimer = setTimeout(() => {
    rt.debounceTimer = null
    void refreshFromDisk(rt, false, true)
  }, WATCH_DEBOUNCE_MS)
  if (typeof rt.debounceTimer.unref === 'function') {
    rt.debounceTimer.unref()
  }
}

function runProbeProcess(
  rt: WorkerRuntime,
  signal?: AbortSignal
): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    if (!fs.existsSync(rt.probeScriptPath)) {
      resolve({
        ok: false,
        error: `No se encontró el script de captura manual: ${rt.probeScriptPath}`
      })
      return
    }

    const args = [
      rt.probeScriptPath,
      '--out',
      rt.snapshotPath,
      '--timeout',
      String(rt.probeTimeoutSeconds)
    ]

    let settled = false
    let stderr = ''
    let stdout = ''
    let child: ChildProcess

    const finish = (result: { ok: true } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(safetyTimer)
      signal?.removeEventListener('abort', onAbort)
      if (rt.activeChild === child) {
        rt.activeChild = null
      }
      resolve(result)
    }

    try {
      child = spawn(rt.pythonBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env
      })
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'ENOENT') {
        resolve({
          ok: false,
          error: `No se encontró "${rt.pythonBin}" en PATH. Instala Python 3 para usar el refresco manual.`
        })
      } else {
        resolve({
          ok: false,
          error: `Error al iniciar el refresco manual: ${err instanceof Error ? err.message : String(err)}`
        })
      }
      return
    }

    rt.activeChild = child

    const killChild = () => {
      if (!child.killed) {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }
    }

    const onAbort = () => {
      killChild()
      finish({ ok: false, error: 'Refresco cancelado.' })
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const safetyTimeoutMs = (rt.probeTimeoutSeconds + 5) * 1000
    const safetyTimer = setTimeout(() => {
      killChild()
      finish({
        ok: false,
        error: `Tiempo de espera agotado (${rt.probeTimeoutSeconds}s) esperando respuesta de agy.`
      })
    }, safetyTimeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDIO_BYTES) {
        stdout += chunk.toString('utf8').slice(0, MAX_STDIO_BYTES - stdout.length)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDIO_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_STDIO_BYTES - stderr.length)
      }
    })

    child.on('error', (err) => {
      const code = (err as { code?: string }).code
      if (code === 'ENOENT') {
        finish({
          ok: false,
          error: `No se encontró "${rt.pythonBin}" en PATH. Instala Python 3 para usar el refresco manual.`
        })
      } else {
        finish({ ok: false, error: `Error ejecutando ${rt.pythonBin}: ${err.message}` })
      }
    })

    child.on('close', (exitCode, termSignal) => {
      if (exitCode === 0) {
        finish({ ok: true })
        return
      }
      const detail = stderr.trim() || stdout.trim()
      if (detail) {
        finish({ ok: false, error: detail })
        return
      }
      if (termSignal) {
        finish({ ok: false, error: `El proceso de captura terminó por señal ${termSignal}.` })
        return
      }
      finish({
        ok: false,
        error: `El script de captura salió con código ${exitCode ?? 'desconocido'}.`
      })
    })
  })
}

async function runManualRefresh(
  rt: WorkerRuntime,
  signal?: AbortSignal
): Promise<QuotaRefreshResult> {
  if (rt.refreshing) {
    return {
      ok: false,
      status: 'in_flight',
      state: getStateSnapshot(rt)
    }
  }

  const now = Date.now()
  if (rt.cooldownUntil !== null && now < rt.cooldownUntil) {
    return {
      ok: false,
      status: 'cooldown',
      retryAfterMs: rt.cooldownUntil - now,
      state: getStateSnapshot(rt)
    }
  }

  rt.refreshing = true
  rt.lastError = null
  broadcastState(rt)

  const outcome = await runProbeProcess(rt, signal)

  rt.refreshing = false
  if (rt.disposed) {
    return {
      ok: false,
      status: 'error',
      error: 'Worker detenido.',
      state: getStateSnapshot(rt)
    }
  }

  if (outcome.ok) {
    rt.cooldownUntil = Date.now() + rt.cooldownMs
    rt.lastError = null
    // Re-attach watcher in case probe created the snapshot directory for the first time
    attachWatcher(rt)
    await refreshFromDisk(rt, true, true)
    return {
      ok: true,
      status: 'updated',
      state: getStateSnapshot(rt)
    }
  }

  rt.lastError = outcome.error
  rt.passiveCapture = inspectPassiveCapture(rt.settingsPath, rt.scriptPath)
  rt.watchBridge = inspectWatchBridge(rt.watchConfigPath, rt.watchStatePath)
  broadcastState(rt)
  return {
    ok: false,
    status: 'error',
    error: outcome.error,
    state: getStateSnapshot(rt)
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (runtime) {
    await deactivate()
  }

  const snapshotPath = resolveSnapshotPath()
  const settingsPath = resolveSettingsPath()
  const scriptPath = resolveCaptureScriptPath()
  const watchConfigPath = resolveWatchConfigPath()
  const watchStatePath = resolveWatchStatePath()
  const initialSnapshot = readSnapshotFromDisk(snapshotPath)

  const rt: WorkerRuntime = {
    orca,
    snapshotPath,
    settingsPath,
    scriptPath,
    probeScriptPath: resolveProbeScriptPath(),
    watchConfigPath,
    watchStatePath,
    watchSyncScriptPath: resolveWatchSyncScriptPath(),
    pythonBin: process.env.AGY_QUOTA_PYTHON?.trim() || 'python3',
    cooldownMs: resolveCooldownMs(),
    probeTimeoutSeconds: resolveProbeTimeoutSeconds(),
    snapshot: initialSnapshot,
    passiveCapture: inspectPassiveCapture(settingsPath, scriptPath),
    watchBridge: inspectWatchBridge(watchConfigPath, watchStatePath),
    refreshing: false,
    cooldownUntil: null,
    lastError: null,
    activeChild: null,
    activeSyncChild: null,
    watcher: null,
    watchedPath: null,
    debounceTimer: null,
    lastStatusKey: null,
    lastObservedSnapshotKey: snapshotChangeKey(initialSnapshot),
    disposed: false
  }
  runtime = rt

  await syncStatusBar(rt, true)
  attachWatcher(rt)

  orca.panels.handle('quota.get', async () => {
    rt.snapshot = readSnapshotFromDisk(rt.snapshotPath)
    rt.passiveCapture = inspectPassiveCapture(rt.settingsPath, rt.scriptPath)
    rt.watchBridge = inspectWatchBridge(rt.watchConfigPath, rt.watchStatePath)
    await syncStatusBar(rt)
    return getStateSnapshot(rt)
  })

  orca.panels.handle('quota.refresh', async (_input, { signal }) => {
    return await runManualRefresh(rt, signal)
  })

  orca.commands.register('agy-quota.refresh', async (_args, { signal }) => {
    const result = await runManualRefresh(rt, signal)
    if (result.status === 'updated') {
      return `Cuota actualizada: ${formatStatusBarText(result.state.snapshot)}`
    }
    if (result.status === 'cooldown') {
      const secs = Math.max(1, Math.ceil((result.retryAfterMs ?? 0) / 1000))
      return `Espera ${secs}s antes de volver a refrescar la cuota.`
    }
    if (result.status === 'in_flight') {
      return 'Ya hay un refresco de cuota en curso.'
    }
    return `No se pudo refrescar la cuota: ${result.error ?? 'error desconocido'}`
  })
}

export async function deactivate(): Promise<void> {
  const rt = runtime
  runtime = null
  if (!rt) return

  rt.disposed = true
  closeWatcher(rt)

  if (rt.activeChild && !rt.activeChild.killed) {
    try {
      rt.activeChild.kill('SIGTERM')
    } catch {
      // ignore
    }
    rt.activeChild = null
  }

  if (rt.activeSyncChild && !rt.activeSyncChild.killed) {
    try {
      rt.activeSyncChild.kill('SIGTERM')
    } catch {
      // ignore
    }
    rt.activeSyncChild = null
  }
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, describe, mountWorker, test, type TestWorker } from 'orca/testing'
import type { QuotaSnapshot } from './protocol'
import {
  buildStatusBarPayload,
  computeTone,
  formatStatusBarText,
  formatStatusBarTooltip,
  parseQuotaSnapshot
} from './quota'
import * as workerModule from './worker'

let activeWorker: TestWorker | undefined
const tempDirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}

const ENV_KEYS = [
  'AGY_QUOTA_SNAPSHOT_PATH',
  'AGY_QUOTA_SETTINGS_PATH',
  'AGY_QUOTA_PROBE_SCRIPT',
  'AGY_QUOTA_PYTHON',
  'AGY_QUOTA_COOLDOWN_MS',
  'AGY_QUOTA_PROBE_TIMEOUT_S',
  'AGY_WATCH_SYNC_CONFIG',
  'AGY_WATCH_SYNC_STATE',
  'AGY_WATCH_SYNC_SCRIPT'
] as const

function saveAndSetEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>) {
  for (const key of ENV_KEYS) {
    if (!(key in savedEnv)) {
      savedEnv[key] = process.env[key]
    }
    if (key in overrides) {
      const val = overrides[key]
      if (val === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = val
      }
    }
  }
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-worker-test-'))
  tempDirs.push(dir)
  return dir
}

function makeFullSnapshot(updatedAt = 1_700_000_000_000): QuotaSnapshot {
  return {
    email: 'dev@example.com',
    plan_tier: 'Pro',
    model: {
      id: 'gemini-4-neon-high',
      display_name: 'Gemini 4 Neon (High)',
      effort: 'high'
    },
    version: '1.5.20',
    updatedAt,
    quota: {
      'gemini-5h': {
        remaining_fraction: 0.99,
        reset_time: new Date(updatedAt + 4 * 3600_000).toISOString()
      },
      'gemini-weekly': {
        remaining_fraction: 0.88,
        reset_time: new Date(updatedAt + 5 * 86_400_000).toISOString()
      },
      '3p-5h': {
        remaining_fraction: 0.5,
        reset_time: new Date(updatedAt + 2 * 3600_000).toISOString()
      },
      '3p-weekly': {
        remaining_fraction: 0.9,
        reset_time: new Date(updatedAt + 6 * 86_400_000).toISOString()
      }
    }
  }
}

afterEach(async () => {
  if (activeWorker) {
    await activeWorker.deactivate()
    activeWorker = undefined
  }
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
    delete savedEnv[key]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('quota formatting and tone', () => {
  test('formats all 4 buckets with exact status bar syntax', () => {
    const snap = makeFullSnapshot()
    assert.equal(
      formatStatusBarText(snap),
      'AGY Gemini 99% 5h • 88% W  Claude/GPT 50% 5h • 90% W'
    )
    assert.equal(computeTone(snap), 'success')
  })

  test('handles partial buckets and empty snapshots gracefully', () => {
    assert.equal(formatStatusBarText(null), 'AGY sin lectura')
    assert.equal(computeTone(null), 'neutral')

    const onlyGemini5h: QuotaSnapshot = {
      updatedAt: 1_700_000_000_000,
      quota: { 'gemini-5h': { remaining_fraction: 0.72 } }
    }
    assert.equal(formatStatusBarText(onlyGemini5h), 'AGY Gemini 72% 5h')

    const onlyThirdPartyWeekly: QuotaSnapshot = {
      updatedAt: 1_700_000_000_000,
      quota: { '3p-weekly': { remaining_fraction: 0.45 } }
    }
    assert.equal(formatStatusBarText(onlyThirdPartyWeekly), 'AGY Claude/GPT 45% W')
    assert.equal(computeTone(onlyThirdPartyWeekly), 'warning')
  })

  test('computes tone thresholds from lowest remaining fraction', () => {
    const snapAt50: QuotaSnapshot = {
      updatedAt: 1_700_000_000_000,
      quota: {
        'gemini-5h': { remaining_fraction: 0.99 },
        '3p-5h': { remaining_fraction: 0.5 }
      }
    }
    assert.equal(computeTone(snapAt50), 'success')

    const snapAt20: QuotaSnapshot = {
      updatedAt: 1_700_000_000_000,
      quota: {
        'gemini-5h': { remaining_fraction: 0.99 },
        '3p-5h': { remaining_fraction: 0.2 }
      }
    }
    assert.equal(computeTone(snapAt20), 'warning')

    const snapBelow20: QuotaSnapshot = {
      updatedAt: 1_700_000_000_000,
      quota: {
        'gemini-5h': { remaining_fraction: 0.99 },
        '3p-5h': { remaining_fraction: 0.19 }
      }
    }
    assert.equal(computeTone(snapBelow20), 'danger')
  })

  test('builds rich tooltip with email, percentages, reset countdown, and timestamp within 256 chars', () => {
    const now = 1_700_000_060_000
    const snap = makeFullSnapshot(1_700_000_000_000)
    const tooltip = formatStatusBarTooltip(snap, now)
    assert.ok(tooltip.length <= 256, `tooltip length ${tooltip.length} exceeded 256`)
    assert.ok(tooltip.includes('dev@example.com'))
    assert.ok(tooltip.includes('Gemini 5h: 99% (1% usado)'))
    assert.ok(tooltip.includes('Claude/GPT 5h: 50% (50% usado)'))
    assert.ok(tooltip.includes('en '))
    assert.ok(tooltip.includes('Act:'))

    const payload = buildStatusBarPayload(snap, now)
    assert.equal(payload.id, 'agy-quota-bar')
    assert.equal(payload.icon, 'gauge')
    assert.equal(payload.tone, 'success')
    assert.ok(payload.tooltip.length <= 256)
  })

  test('parseQuotaSnapshot rejects invalid payloads and normalizes fractions', () => {
    assert.equal(parseQuotaSnapshot(null), null)
    assert.equal(parseQuotaSnapshot({}), null)
    const parsed = parseQuotaSnapshot({
      email: 'a@b.com',
      quota: { 'gemini-5h': { remaining_fraction: 1.5 } },
      updatedAt: 123456
    })
    assert.ok(parsed)
    assert.equal(parsed.quota['gemini-5h'].remaining_fraction, 1)
  })
})

describe('worker passive capture and watching', () => {
  test('activates cleanly when directory does not exist and never auto-refreshes', async () => {
    const dir = makeTempDir()
    const missingDir = path.join(dir, 'nested', 'antigravity-cli')
    const snapshotPath = path.join(missingDir, 'quota-snapshot.json')
    const settingsPath = path.join(missingDir, 'settings.json')
    const probeCalledMarker = path.join(dir, 'probe-called')
    const probeScript = path.join(dir, 'probe.py')
    fs.writeFileSync(
      probeScript,
      `import pathlib, sys\npathlib.Path(${JSON.stringify(probeCalledMarker)}).write_text("called")\n`
    )

    saveAndSetEnv({
      AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
      AGY_QUOTA_SETTINGS_PATH: settingsPath,
      AGY_QUOTA_PROBE_SCRIPT: probeScript,
      AGY_WATCH_SYNC_CONFIG: path.join(missingDir, 'watch-sync.json'),
      AGY_WATCH_SYNC_STATE: path.join(missingDir, '.watch-sync-state.json')
    })

    activeWorker = await mountWorker(workerModule)
    const statusCalls = activeWorker.host.callsOf('statusBar.update') as Array<{
      text?: string
      tone?: string
    }>
    assert.equal(statusCalls.length, 1)
    assert.equal(statusCalls[0].text, 'AGY sin lectura')
    assert.equal(statusCalls[0].tone, 'neutral')

    const state = await activeWorker.request('quota.get')
    assert.equal(state.snapshot, null)
    assert.equal(state.passiveCapture.configured, false)
    assert.equal(state.passiveCapture.reason, 'missing_settings')
    assert.equal(state.watchBridge.configured, false)
    assert.equal(state.watchBridge.enabled, false)
    assert.equal(fs.existsSync(probeCalledMarker), false)
    assert.deepEqual(activeWorker.refusals, [])
  })

  test('detects passive capture settings and updates on atomic snapshot replacement', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const settingsPath = path.join(dir, 'settings.json')

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        statusLine: {
          type: 'command',
          command: '~/.gemini/antigravity-cli/agy-quota-capture.sh',
          enabled: true,
          stack_with_default: true
        }
      })
    )

    saveAndSetEnv({
      AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
      AGY_QUOTA_SETTINGS_PATH: settingsPath,
      AGY_WATCH_SYNC_CONFIG: path.join(dir, 'watch-sync.json'),
      AGY_WATCH_SYNC_STATE: path.join(dir, '.watch-sync-state.json')
    })

    activeWorker = await mountWorker(workerModule)
    const initial = await activeWorker.request('quota.get')
    assert.equal(initial.passiveCapture.configured, true)
    assert.equal(initial.passiveCapture.stackWithDefault, true)

    // Atomic tmp + rename write into watched directory
    const tmpPath = path.join(dir, '.quota-snapshot.tmp')
    fs.writeFileSync(tmpPath, JSON.stringify(makeFullSnapshot()))
    fs.renameSync(tmpPath, snapshotPath)

    // Wait briefly for fs.watch + 100ms debounce to deliver update
    const deadline = Date.now() + 2500
    while (Date.now() < deadline) {
      const updates = activeWorker.host.callsOf('statusBar.update') as Array<{
        text?: string
        tone?: string
      }>
      const last = updates[updates.length - 1]
      if (last?.text === 'AGY Gemini 99% 5h • 88% W  Claude/GPT 50% 5h • 90% W') {
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }

    const updates = activeWorker.host.callsOf('statusBar.update') as Array<{
      text?: string
      tone?: string
    }>
    const last = updates[updates.length - 1]
    assert.equal(last.text, 'AGY Gemini 99% 5h • 88% W  Claude/GPT 50% 5h • 90% W')
    assert.equal(last.tone, 'success')
    assert.ok(activeWorker.posts.some((p) => p.event === 'quota.updated'))
    assert.deepEqual(activeWorker.refusals, [])
  })
})

describe('worker manual refresh, single-flight lock, and cooldown', () => {
  test('enforces single-flight lock and 60s cooldown on manual refresh', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const settingsPath = path.join(dir, 'settings.json')
    const countFile = path.join(dir, 'runs.txt')
    const probeScript = path.join(dir, 'mock-probe.py')

    // Mock probe sleeps 150ms, increments run counter, and writes atomic snapshot
    fs.writeFileSync(
      probeScript,
      `
import argparse, json, os, time
p = argparse.ArgumentParser()
p.add_argument("--out", required=True)
p.add_argument("--timeout", default="10")
args = p.parse_args()
count_file = ${JSON.stringify(countFile)}
prev = int(open(count_file).read().strip()) if os.path.exists(count_file) else 0
open(count_file, "w").write(str(prev + 1))
time.sleep(0.15)
data = ${JSON.stringify(makeFullSnapshot())}
tmp = args.out + ".tmp"
open(tmp, "w").write(json.dumps(data))
os.replace(tmp, args.out)
`.trim()
    )

    saveAndSetEnv({
      AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
      AGY_QUOTA_SETTINGS_PATH: settingsPath,
      AGY_QUOTA_PROBE_SCRIPT: probeScript,
      AGY_QUOTA_COOLDOWN_MS: '60000',
      AGY_WATCH_SYNC_CONFIG: path.join(dir, 'watch-sync.json'),
      AGY_WATCH_SYNC_STATE: path.join(dir, '.watch-sync-state.json')
    })

    activeWorker = await mountWorker(workerModule)

    // Launch two refreshes concurrently -> second must hit single-flight lock
    const p1 = activeWorker.request('quota.refresh')
    const p2 = activeWorker.request('quota.refresh')
    const [r1, r2] = await Promise.all([p1, p2])

    assert.equal(r1.ok, true)
    assert.equal(r1.status, 'updated')
    assert.equal(r2.ok, false)
    assert.equal(r2.status, 'in_flight')

    // Subsequent call within 60s must hit cooldown without spawning probe again
    const r3 = await activeWorker.request('quota.refresh')
    assert.equal(r3.ok, false)
    assert.equal(r3.status, 'cooldown')
    assert.ok((r3.retryAfterMs ?? 0) > 0)

    // Command palette refresh also respects cooldown
    const cmdOutput = await activeWorker.command('agy-quota.refresh')
    assert.equal(typeof cmdOutput, 'string')
    assert.ok((cmdOutput as string).includes('Espera'))

    // Probe script ran strictly ONCE across all 4 attempts!
    assert.equal(fs.readFileSync(countFile, 'utf8').trim(), '1')
    assert.deepEqual(activeWorker.refusals, [])
  })

  test('reports clear inline error when python or probe fails', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const settingsPath = path.join(dir, 'settings.json')
    const probeScript = path.join(dir, 'fail-probe.py')
    fs.writeFileSync(
      probeScript,
      'import sys\nsys.stderr.write("No se encontró agy en PATH\\n")\nsys.exit(127)\n'
    )

    saveAndSetEnv({
      AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
      AGY_QUOTA_SETTINGS_PATH: settingsPath,
      AGY_QUOTA_PROBE_SCRIPT: probeScript,
      AGY_WATCH_SYNC_CONFIG: path.join(dir, 'watch-sync.json'),
      AGY_WATCH_SYNC_STATE: path.join(dir, '.watch-sync-state.json')
    })

    activeWorker = await mountWorker(workerModule)
    const res = await activeWorker.request('quota.refresh')
    assert.equal(res.ok, false)
    assert.equal(res.status, 'error')
    assert.ok(res.error?.includes('agy'))
    assert.equal(res.state.lastError, res.error)
    assert.equal(res.state.cooldownUntil, null)
    assert.deepEqual(activeWorker.refusals, [])
  })

  test('triggers opt-in watch sync asynchronously on snapshot change without leaking token', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const settingsPath = path.join(dir, 'settings.json')
    const watchConfigPath = path.join(dir, 'watch-sync.json')
    const watchStatePath = path.join(dir, '.watch-sync-state.json')
    const syncMarker = path.join(dir, 'sync-called.txt')
    const mockSyncScript = path.join(dir, 'mock-sync.py')

    fs.writeFileSync(
      watchConfigPath,
      JSON.stringify({
        enabled: true,
        url: 'https://agy-watch-bridge.example.workers.dev/ignored-path?secret=1',
        token: 'super-secret-sync-token'
      })
    )
    fs.writeFileSync(
      mockSyncScript,
      `
import argparse, json, pathlib, time
p = argparse.ArgumentParser()
p.add_argument("--config")
p.add_argument("--snapshot")
p.add_argument("--state")
args = p.parse_args()
pathlib.Path(${JSON.stringify(syncMarker)}).write_text("synced")
pathlib.Path(args.state).write_text(json.dumps({"lastDigest": "abc", "lastSyncedAt": int(time.time() * 1000), "lastError": None}))
`.trim()
    )

    saveAndSetEnv({
      AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
      AGY_QUOTA_SETTINGS_PATH: settingsPath,
      AGY_WATCH_SYNC_CONFIG: watchConfigPath,
      AGY_WATCH_SYNC_STATE: watchStatePath,
      AGY_WATCH_SYNC_SCRIPT: mockSyncScript
    })

    activeWorker = await mountWorker(workerModule)
    const initial = await activeWorker.request('quota.get')
    assert.equal(initial.watchBridge.configured, true)
    assert.equal(initial.watchBridge.enabled, true)
    assert.equal(initial.watchBridge.url, 'https://agy-watch-bridge.example.workers.dev')
    assert.ok(!JSON.stringify(initial).includes('super-secret-sync-token'))
    assert.equal(fs.existsSync(syncMarker), false)

    // Write atomic snapshot -> fs.watch triggers async sync helper
    const tmpPath = path.join(dir, '.quota-snapshot.tmp')
    fs.writeFileSync(tmpPath, JSON.stringify(makeFullSnapshot()))
    fs.renameSync(tmpPath, snapshotPath)

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !fs.existsSync(syncMarker)) {
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(fs.existsSync(syncMarker), true)

    const after = await activeWorker.request('quota.get')
    assert.equal(typeof after.watchBridge.lastSyncedAt, 'number')
    assert.equal(after.watchBridge.lastError, null)
    assert.deepEqual(activeWorker.refusals, [])
  })
})

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SYNC_SCRIPT = path.join(REPO_DIR, 'scripts', 'sync-watch-bridge.py')
const CAPTURE_SCRIPT = path.join(REPO_DIR, 'scripts', 'agy-quota-capture.sh')
const SETUP_SCRIPT = path.join(REPO_DIR, 'watch-bridge', 'setup-sync.sh')

const tempDirs: string[] = []
const servers: http.Server[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watch-sync-test-'))
  tempDirs.push(dir)
  return dir
}

function runCmd(
  command: string,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env ?? process.env
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
    if (options.input !== undefined) {
      child.stdin.write(options.input)
    }
    child.stdin.end()
  })
}

interface ReceivedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: string
}

async function startLocalServer(
  statusCode = 200,
  responseBody = '{"ok":true,"changed":true,"alertsSent":0}'
): Promise<{ url: string; requests: ReceivedRequest[] }> {
  const requests: ReceivedRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8')
      })
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true,"service":"agy-quota-watch-bridge"}')
        return
      }
      res.writeHead(statusCode, { 'Content-Type': 'application/json' })
      res.end(responseBody)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return { url: `http://127.0.0.1:${addr.port}`, requests }
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    email: 'private-user@example.com',
    plan_tier: 'Pro',
    version: '1.5.20',
    model: {
      id: 'gemini-4-neon-high',
      display_name: 'Gemini 4 Neon (High)',
      effort: 'high'
    },
    updatedAt: 1_796_038_233_109,
    quota: {
      'gemini-5h': {
        remaining_fraction: 0.98,
        reset_time: '2026-11-30T15:50:00.000Z',
        reset_in_seconds: 15600
      },
      'gemini-weekly': {
        remaining_fraction: 0.86,
        reset_time: '2026-12-06T23:30:00.000Z',
        reset_in_seconds: 561600
      }
    },
    ...overrides
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    s.closeAllConnections()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/sync-watch-bridge.py', () => {
  test('exits 0 with ZERO network calls when watch-sync.json is missing or disabled', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const configPath = path.join(dir, 'watch-sync.json')
    const statePath = path.join(dir, '.watch-sync-state.json')
    fs.writeFileSync(snapshotPath, JSON.stringify(makeSnapshot()))

    const srv = await startLocalServer()

    // 1. Config missing -> exit 0, 0 requests, no state file written
    const missingRes = await runCmd('python3', [
      SYNC_SCRIPT,
      '--config',
      configPath,
      '--snapshot',
      snapshotPath,
      '--state',
      statePath
    ])
    assert.equal(missingRes.status, 0)
    assert.equal(srv.requests.length, 0)
    assert.equal(fs.existsSync(statePath), false)

    // 2. Config exists with enabled: false -> exit 0, 0 requests
    fs.writeFileSync(
      configPath,
      JSON.stringify({ enabled: false, url: srv.url, token: 'tok-123' })
    )
    const disabledRes = await runCmd('python3', [
      SYNC_SCRIPT,
      '--config',
      configPath,
      '--snapshot',
      snapshotPath,
      '--state',
      statePath
    ])
    assert.equal(disabledRes.status, 0)
    assert.equal(srv.requests.length, 0)
    assert.equal(fs.existsSync(statePath), false)
  })

  test('omits email by default, dedupes repeat runs (ignoring updatedAt/reset_in_seconds), and sends when percentage changes or --force is passed', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const configPath = path.join(dir, 'watch-sync.json')
    const statePath = path.join(dir, '.watch-sync-state.json')

    const srv = await startLocalServer()
    fs.writeFileSync(
      configPath,
      JSON.stringify({ enabled: true, url: srv.url, token: 'sync-tok-abc' })
    )
    fs.writeFileSync(snapshotPath, JSON.stringify(makeSnapshot()))

    const runSync = (extraArgs: string[] = []) =>
      runCmd('python3', [
        SYNC_SCRIPT,
        '--config',
        configPath,
        '--snapshot',
        snapshotPath,
        '--state',
        statePath,
        ...extraArgs
      ])

    // 1. Initial POST
    const r1 = await runSync()
    assert.equal(r1.status, 0)
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].method, 'POST')
    assert.equal(srv.requests[0].url, '/quota')
    assert.equal(srv.requests[0].headers.authorization, 'Bearer sync-tok-abc')

    const sent1 = JSON.parse(srv.requests[0].body) as Record<string, any>
    // Privacy: email MUST be omitted by default!
    assert.equal('email' in sent1, false)
    assert.equal('plan_tier' in sent1, false)
    assert.equal(sent1.model.display_name, 'Gemini 4 Neon (High)')
    assert.equal(sent1.version, '1.5.20')
    assert.equal(sent1.quota['gemini-5h'].remaining_fraction, 0.98)
    assert.equal('reset_in_seconds' in sent1.quota['gemini-5h'], false)

    // 2. Same rounded percentages with new updatedAt & reset_in_seconds -> DEDUPED (0 new POSTs)
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify(
        makeSnapshot({
          updatedAt: 1_796_038_999_999,
          quota: {
            'gemini-5h': {
              remaining_fraction: 0.981,
              reset_time: '2026-11-30T15:50:00.000Z',
              reset_in_seconds: 12000
            },
            'gemini-weekly': {
              remaining_fraction: 0.86,
              reset_time: '2026-12-06T23:30:00.000Z',
              reset_in_seconds: 558000
            }
          }
        })
      )
    )
    const r2 = await runSync()
    assert.equal(r2.status, 0)
    assert.equal(srv.requests.length, 1)

    // 3. --force bypasses dedupe
    const rForce = await runSync(['--force'])
    assert.equal(rForce.status, 0)
    assert.equal(srv.requests.length, 2)

    // 4. Changed percentage (98% -> 75%) sends a new POST
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify(
        makeSnapshot({
          quota: {
            'gemini-5h': {
              remaining_fraction: 0.75,
              reset_time: '2026-11-30T15:50:00.000Z'
            },
            'gemini-weekly': {
              remaining_fraction: 0.86,
              reset_time: '2026-12-06T23:30:00.000Z'
            }
          }
        })
      )
    )
    const r3 = await runSync()
    assert.equal(r3.status, 0)
    assert.equal(srv.requests.length, 3)

    // 5. Opt-in includeEmail: true sends email
    fs.writeFileSync(
      configPath,
      JSON.stringify({ enabled: true, url: srv.url, token: 'sync-tok-abc', includeEmail: true })
    )
    const rEmail = await runSync()
    assert.equal(rEmail.status, 0)
    assert.equal(srv.requests.length, 4)
    const sentEmail = JSON.parse(srv.requests[3].body) as Record<string, any>
    assert.equal(sentEmail.email, 'private-user@example.com')

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, any>
    assert.equal(state.lastError, null)
    assert.equal(typeof state.lastSyncedAt, 'number')
  })

  test('handles HTTP/network errors gracefully by default (exit 0) and exits non-zero with --strict', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const configPath = path.join(dir, 'watch-sync.json')
    const statePath = path.join(dir, '.watch-sync-state.json')
    fs.writeFileSync(snapshotPath, JSON.stringify(makeSnapshot()))

    const srv = await startLocalServer(500, '{"ok":false,"error":"boom"}')
    fs.writeFileSync(
      configPath,
      JSON.stringify({ enabled: true, url: srv.url, token: 'sync-tok-abc' })
    )

    const nonStrict = await runCmd('python3', [
      SYNC_SCRIPT,
      '--config',
      configPath,
      '--snapshot',
      snapshotPath,
      '--state',
      statePath
    ])
    assert.equal(nonStrict.status, 0)
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, any>
    assert.ok(String(state.lastError).includes('HTTP 500'))

    const strictRes = await runCmd('python3', [
      SYNC_SCRIPT,
      '--config',
      configPath,
      '--snapshot',
      snapshotPath,
      '--state',
      statePath,
      '--strict'
    ])
    assert.equal(strictRes.status, 1)
    assert.ok(strictRes.stderr.includes('HTTP 500'))
  })

  test('build_ssl_context resolves fallback system CA bundle when Python default verify paths are missing without disabling TLS verification', async () => {
    const dir = makeTempDir()
    const fakeBundle = path.join(dir, 'ca-bundle.pem')
    const envBundle = path.join(dir, 'env-ca.pem')
    const defaultCaFile = path.join(dir, 'default-ca.pem')
    const defaultCaDir = path.join(dir, 'default-certs')
    fs.writeFileSync(fakeBundle, '')
    fs.writeFileSync(envBundle, '')
    fs.writeFileSync(defaultCaFile, '')
    fs.mkdirSync(defaultCaDir)

    const pyCode = `
import importlib.util
import json
import os
import ssl
import sys
import types
from unittest import mock

script_path, fake_bundle, env_bundle, default_cafile, default_capath = sys.argv[1:6]
spec = importlib.util.spec_from_file_location("sync_watch_bridge", script_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert list(mod.CA_BUNDLE_CANDIDATES) == [
    "/etc/ssl/cert.pem",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/opt/homebrew/etc/ca-certificates/cert.pem",
    "/usr/local/etc/ca-certificates/cert.pem",
]

empty_paths = types.SimpleNamespace(cafile=None, capath=None)
real_create = ssl.create_default_context

def spy_create():
    calls = []
    def _fake(*args, **kwargs):
        calls.append({"args": args, "kwargs": kwargs})
        ctx = real_create()
        return ctx
    return calls, _fake

# 1. Missing default verify paths + unset SSL_CERT_FILE -> picks first existing fallback CA bundle
calls, fake_create = spy_create()
with mock.patch.dict(os.environ, {}, clear=False):
    os.environ.pop("SSL_CERT_FILE", None)
    with mock.patch.object(mod.ssl, "get_default_verify_paths", return_value=empty_paths), \\
         mock.patch.object(mod, "CA_BUNDLE_CANDIDATES", ("/nonexistent/ca1.pem", fake_bundle, "/nonexistent/ca2.pem")), \\
         mock.patch.object(mod.ssl, "create_default_context", side_effect=fake_create):
        ctx = mod.build_ssl_context()
assert calls == [{"args": (), "kwargs": {"cafile": fake_bundle}}], calls
assert ctx.verify_mode == ssl.CERT_REQUIRED
assert ctx.check_hostname is True

# 2. SSL_CERT_FILE set & exists -> uses default context without fallback override
calls, fake_create = spy_create()
with mock.patch.dict(os.environ, {"SSL_CERT_FILE": env_bundle}, clear=False), \\
     mock.patch.object(mod.ssl, "get_default_verify_paths", return_value=empty_paths), \\
     mock.patch.object(mod, "CA_BUNDLE_CANDIDATES", (fake_bundle,)), \\
     mock.patch.object(mod.ssl, "create_default_context", side_effect=fake_create):
    ctx = mod.build_ssl_context()
assert calls == [{"args": (), "kwargs": {}}], calls
assert ctx.verify_mode == ssl.CERT_REQUIRED
assert ctx.check_hostname is True

# 3. DefaultVerifyPaths.cafile exists -> uses default context without fallback override
calls, fake_create = spy_create()
with mock.patch.dict(os.environ, {}, clear=False):
    os.environ.pop("SSL_CERT_FILE", None)
    with mock.patch.object(mod.ssl, "get_default_verify_paths", return_value=types.SimpleNamespace(cafile=default_cafile, capath=None)), \\
         mock.patch.object(mod, "CA_BUNDLE_CANDIDATES", (fake_bundle,)), \\
         mock.patch.object(mod.ssl, "create_default_context", side_effect=fake_create):
        ctx = mod.build_ssl_context()
assert calls == [{"args": (), "kwargs": {}}], calls

# 4. DefaultVerifyPaths.capath exists -> uses default context without fallback override
calls, fake_create = spy_create()
with mock.patch.dict(os.environ, {}, clear=False):
    os.environ.pop("SSL_CERT_FILE", None)
    with mock.patch.object(mod.ssl, "get_default_verify_paths", return_value=types.SimpleNamespace(cafile=None, capath=default_capath)), \\
         mock.patch.object(mod, "CA_BUNDLE_CANDIDATES", (fake_bundle,)), \\
         mock.patch.object(mod.ssl, "create_default_context", side_effect=fake_create):
        ctx = mod.build_ssl_context()
assert calls == [{"args": (), "kwargs": {}}], calls

# 5. Neither default paths nor fallback candidates exist -> still returns strict verifying default context
calls, fake_create = spy_create()
with mock.patch.dict(os.environ, {}, clear=False):
    os.environ.pop("SSL_CERT_FILE", None)
    with mock.patch.object(mod.ssl, "get_default_verify_paths", return_value=empty_paths), \\
         mock.patch.object(mod, "CA_BUNDLE_CANDIDATES", ("/nonexistent/ca1.pem",)), \\
         mock.patch.object(mod.ssl, "create_default_context", side_effect=fake_create):
        ctx = mod.build_ssl_context()
assert calls == [{"args": (), "kwargs": {}}], calls
assert ctx.verify_mode == ssl.CERT_REQUIRED
assert ctx.check_hostname is True

# 6. Real system CA bundle check (when present on host, e.g. /etc/ssl/cert.pem on macOS)
real_candidate = next((p for p in mod.CA_BUNDLE_CANDIDATES if os.path.isfile(p)), None)
if real_candidate:
    with mock.patch.dict(os.environ, {}, clear=False):
        os.environ.pop("SSL_CERT_FILE", None)
        with mock.patch.object(mod.ssl, "get_default_verify_paths", return_value=empty_paths):
            real_ctx = mod.build_ssl_context()
    assert real_ctx.verify_mode == ssl.CERT_REQUIRED
    assert real_ctx.check_hostname is True

# 7. post_snapshot passes a verifying SSLContext to urllib.request.urlopen
seen = {}
class DummyResp:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False

def fake_urlopen(req, timeout=None, context=None):
    seen["context"] = context
    return DummyResp()

with mock.patch.object(mod.urllib.request, "urlopen", side_effect=fake_urlopen):
    ok, err = mod.post_snapshot("https://example.invalid", "tok", {"quota": {}}, timeout=5.0)
assert ok is True and err is None
assert isinstance(seen["context"], ssl.SSLContext)
assert seen["context"].verify_mode == ssl.CERT_REQUIRED
assert seen["context"].check_hostname is True

print(json.dumps({"ok": True, "realCandidate": real_candidate}))
`

    const res = await runCmd('python3', [
      '-c',
      pyCode,
      SYNC_SCRIPT,
      fakeBundle,
      envBundle,
      defaultCaFile,
      defaultCaDir
    ])
    assert.equal(res.status, 0, res.stderr || res.stdout)
    const parsed = JSON.parse(res.stdout.trim()) as { ok: boolean }
    assert.equal(parsed.ok, true)
  })
})

describe('agy-quota-capture.sh & setup-sync.sh integration', () => {
  test('agy-quota-capture.sh stays silent and triggers detached sync only when watch-sync.json exists', async () => {
    const dir = makeTempDir()
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const configPath = path.join(dir, 'watch-sync.json')
    const statePath = path.join(dir, '.watch-sync-state.json')
    const srv = await startLocalServer()

    const payload = JSON.stringify({
      email: 'dev@example.com',
      quota: {
        'gemini-5h': { remaining_fraction: 0.91, reset_time: '2026-11-30T15:50:00.000Z' }
      }
    })

    // Without watch-sync.json -> snapshot written, 0 requests
    const res1 = await runCmd(CAPTURE_SCRIPT, [], {
      input: payload,
      env: {
        ...process.env,
        AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
        AGY_WATCH_SYNC_CONFIG: configPath,
        AGY_WATCH_SYNC_STATE: statePath,
        AGY_WATCH_SYNC_SCRIPT: SYNC_SCRIPT
      }
    })
    assert.equal(res1.status, 0)
    assert.equal(res1.stdout, '')
    assert.equal(fs.existsSync(snapshotPath), true)
    assert.equal(srv.requests.length, 0)

    // Enable watch-sync.json -> detached sync fires in background
    fs.writeFileSync(
      configPath,
      JSON.stringify({ enabled: true, url: srv.url, token: 'capture-tok' })
    )
    const res2 = await runCmd(CAPTURE_SCRIPT, [], {
      input: payload,
      env: {
        ...process.env,
        AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
        AGY_WATCH_SYNC_CONFIG: configPath,
        AGY_WATCH_SYNC_STATE: statePath,
        AGY_WATCH_SYNC_SCRIPT: SYNC_SCRIPT
      }
    })
    assert.equal(res2.status, 0)
    assert.equal(res2.stdout, '')

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && srv.requests.length === 0) {
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].headers.authorization, 'Bearer capture-tok')
  })

  test('setup-sync.sh creates chmod 600 config, supports --test and --disable cleanly', async () => {
    const dir = makeTempDir()
    const configPath = path.join(dir, 'watch-sync.json')
    const snapshotPath = path.join(dir, 'quota-snapshot.json')
    const statePath = path.join(dir, '.watch-sync-state.json')
    fs.writeFileSync(snapshotPath, JSON.stringify(makeSnapshot()))

    const srv = await startLocalServer()
    const env = {
      ...process.env,
      AGY_CONFIG_DIR: dir,
      AGY_WATCH_SYNC_CONFIG: configPath,
      AGY_QUOTA_SNAPSHOT_PATH: snapshotPath,
      AGY_WATCH_SYNC_STATE: statePath
    }

    const setupRes = await runCmd(SETUP_SCRIPT, [], {
      input: `${srv.url}\nmy-secret-token\nn\n`,
      env
    })
    assert.equal(setupRes.status, 0, setupRes.stderr)
    const mode = fs.statSync(configPath).mode & 0o777
    assert.equal(mode, 0o600)
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    assert.equal(cfg.enabled, true)
    assert.equal(cfg.url, srv.url)
    assert.equal(cfg.token, 'my-secret-token')
    assert.equal('includeEmail' in cfg, false)

    const testRes = await runCmd(SETUP_SCRIPT, ['--test'], { env })
    assert.equal(testRes.status, 0, testRes.stderr)
    assert.ok(testRes.stdout.includes('Test sync succeeded'))
    assert.ok(srv.requests.some((r) => r.url === '/health'))
    assert.ok(srv.requests.some((r) => r.url === '/quota' && r.method === 'POST'))

    const disableRes = await runCmd(SETUP_SCRIPT, ['--disable'], { env })
    assert.equal(disableRes.status, 0, disableRes.stderr)
    const disabledCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    assert.equal(disabledCfg.enabled, false)
  })
})

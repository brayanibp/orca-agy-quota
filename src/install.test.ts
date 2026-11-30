import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, test } from 'orca/testing'

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_SH = path.join(REPO_DIR, 'install.sh')
const UNINSTALL_SH = path.join(REPO_DIR, 'uninstall.sh')

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-install-test-'))
  tempDirs.push(dir)
  return dir
}

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 })
}

function makeOrca14281ApprovalPayload(approveCommand: string) {
  return {
    id: 'local',
    ok: false,
    error: {
      code: 'approval_required',
      message: 'Approval required before installing local.agy-quota.',
      data: {
        pluginKey: 'local.agy-quota',
        name: 'AGY Quota',
        version: '0.1.0',
        approvalFingerprint: 'ap1-9f8e7d6c5b4a3210',
        grants: {
          execution: 'trusted-worker',
          executionDescription:
            'Runs its own code in a separate Node.js process on the Orca host, with your user account’s access to that machine.',
          capabilities: [],
          contributions: [
            { kind: 'panels', name: 'AGY Quota' },
            { kind: 'commands', name: 'AGY Quota: Toggle Sidebar' },
            { kind: 'commands', name: 'AGY Quota: Refresh' },
            { kind: 'statusBarItems', name: 'AGY sin lectura' }
          ]
        },
        command: approveCommand
      }
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('install.sh regression tests (isolated temp HOME)', () => {
  test('handles Orca 1.4.281 approval_required with error.data.approvalFingerprint (non-interactive)', () => {
    const root = makeTempDir()
    const testHome = path.join(root, 'home')
    const binDir = path.join(root, 'bin')
    const callsLog = path.join(root, 'orca-calls.log')
    fs.mkdirSync(testHome, { recursive: true })
    fs.mkdirSync(binDir, { recursive: true })

    const approveCmd = `orca plugin install "${REPO_DIR}" --approve ap1-9f8e7d6c5b4a3210 --json`
    const payloadJson = JSON.stringify(makeOrca14281ApprovalPayload(approveCmd))
    const stubOrca = path.join(binDir, 'orca')
    writeExecutable(
      stubOrca,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}
if [ "$1" = "plugin" ] && [ "$2" = "install" ]; then
  printf '%s\\n' ${JSON.stringify(payloadJson)}
  exit 3
fi
exit 0
`
    )

    const res = spawnSync(INSTALL_SH, [], {
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        HOME: testHome,
        ORCA_CLI_COMMAND: stubOrca
      }
    })

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr: ${res.stderr}`)
    assert.ok(res.stdout.includes('Orca requires explicit approval'))
    assert.ok(res.stdout.includes('trusted-worker'))
    assert.ok(res.stdout.includes('capabilities: []'))
    assert.ok(res.stdout.includes('ap1-9f8e7d6c5b4a3210'))
    assert.ok(res.stdout.includes('Non-interactive session detected'))

    // Must NEVER auto-approve: stub should only be called once without --approve
    const calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n')
    assert.equal(calls.length, 1)
    assert.ok(!calls[0].includes('--approve'))

    // StatusLine was configured cleanly in isolated HOME
    const settingsPath = path.join(testHome, '.gemini', 'antigravity-cli', 'settings.json')
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.equal(settings.statusLine.command, '~/.gemini/antigravity-cli/agy-quota-capture.sh')
    assert.equal(settings.statusLine.stack_with_default, true)

    // Watch sync helper was installed, while watch-sync.json was NOT created (100% local default)
    const syncHelperPath = path.join(testHome, '.gemini', 'antigravity-cli', 'sync-watch-bridge.py')
    const watchConfigPath = path.join(testHome, '.gemini', 'antigravity-cli', 'watch-sync.json')
    assert.equal(fs.existsSync(syncHelperPath), true)
    assert.equal(fs.existsSync(watchConfigPath), false)
  })

  test('prompts interactively [y/N] with approvalFingerprint and approves only when user answers y', () => {
    const root = makeTempDir()
    const testHome = path.join(root, 'home')
    const binDir = path.join(root, 'bin')
    const callsLog = path.join(root, 'orca-calls.log')
    fs.mkdirSync(testHome, { recursive: true })
    fs.mkdirSync(binDir, { recursive: true })

    const approveCmd = `orca plugin install "${REPO_DIR}" --approve ap1-9f8e7d6c5b4a3210 --json`
    const payloadJson = JSON.stringify(makeOrca14281ApprovalPayload(approveCmd))
    const stubOrca = path.join(binDir, 'orca')
    writeExecutable(
      stubOrca,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}
for arg in "$@"; do
  if [ "$arg" = "--approve" ]; then
    echo '{"ok":true}'
    exit 0
  fi
done
if [ "$1" = "plugin" ] && [ "$2" = "install" ]; then
  printf '%s\\n' ${JSON.stringify(payloadJson)}
  exit 3
fi
exit 0
`
    )

    // Run install.sh inside a Python PTY and answer "y\n" to the interactive prompt
    const ptyRunner = `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = os.environ.copy()
env["HOME"] = ${JSON.stringify(testHome)}
env["ORCA_CLI_COMMAND"] = ${JSON.stringify(stubOrca)}
proc = subprocess.Popen(
    [${JSON.stringify(INSTALL_SH)}, "--skip-statusline"],
    stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True
)
os.close(slave)
out = bytearray()
sent = False
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        out.extend(chunk)
        if not sent and b"[y/N]" in out:
            os.write(master, b"y\\n")
            sent = True
    elif proc.poll() is not None:
        break
proc.wait(timeout=5)
os.close(master)
sys.stdout.write(out.decode("utf-8", errors="replace"))
sys.exit(proc.returncode)
`

    const res = spawnSync('python3', ['-c', ptyRunner], { encoding: 'utf8' })
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\noutput: ${res.stdout}`)
    assert.ok(res.stdout.includes('[y/N]'))
    assert.ok(res.stdout.includes('Approving with fingerprint ap1-9f8e7d6c5b4a3210'))
    assert.ok(res.stdout.includes('installed and approved'))

    const calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n')
    assert.equal(calls.length, 2)
    assert.ok(calls[1].includes('--approve ap1-9f8e7d6c5b4a3210'))
  })

  test('handles already-installed cleanly on re-run without failing', () => {
    const root = makeTempDir()
    const testHome = path.join(root, 'home')
    const binDir = path.join(root, 'bin')
    fs.mkdirSync(testHome, { recursive: true })
    fs.mkdirSync(binDir, { recursive: true })

    const stubOrca = path.join(binDir, 'orca')
    writeExecutable(
      stubOrca,
      `#!/usr/bin/env bash
if [ "$1" = "plugin" ] && [ "$2" = "install" ]; then
  echo '{"ok":false,"error":{"code":"already_installed","message":"Plugin local.agy-quota is already installed."}}'
  exit 1
fi
exit 0
`
    )

    const res = spawnSync(INSTALL_SH, [], {
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        HOME: testHome,
        ORCA_CLI_COMMAND: stubOrca
      }
    })

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr: ${res.stderr}`)
    assert.ok(res.stdout.includes("Orca plugin 'agy-quota' is already installed."))

    // Re-running a second time stays idempotent for both statusLine and already-installed
    const res2 = spawnSync(INSTALL_SH, [], {
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        HOME: testHome,
        ORCA_CLI_COMMAND: stubOrca
      }
    })
    assert.equal(res2.status, 0)
    assert.ok(res2.stdout.includes('already configured'))
    assert.ok(res2.stdout.includes("Orca plugin 'agy-quota' is already installed."))
  })

  test('preserves existing custom statusLine unless --force-statusline is passed', () => {
    const root = makeTempDir()
    const testHome = path.join(root, 'home')
    const agyDir = path.join(testHome, '.gemini', 'antigravity-cli')
    const settingsPath = path.join(agyDir, 'settings.json')
    fs.mkdirSync(agyDir, { recursive: true })
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        colorScheme: 'dark',
        statusLine: { type: 'command', command: '~/custom-statusline.sh', enabled: true }
      })
    )

    const blocked = spawnSync(INSTALL_SH, ['--skip-plugin'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome }
    })
    assert.equal(blocked.status, 2)
    assert.ok(blocked.stderr.includes('Refusing to overwrite'))

    const uninst = spawnSync(UNINSTALL_SH, ['--skip-plugin'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome }
    })
    assert.equal(uninst.status, 0)
    assert.ok(uninst.stdout.includes('Preserved custom statusLine'))
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    assert.equal(after.statusLine.command, '~/custom-statusline.sh')
  })

  test('uninstall.sh removes sync-watch-bridge.py while preserving user watch-sync.json', () => {
    const root = makeTempDir()
    const testHome = path.join(root, 'home')
    const agyDir = path.join(testHome, '.gemini', 'antigravity-cli')
    const syncHelperPath = path.join(agyDir, 'sync-watch-bridge.py')
    const watchConfigPath = path.join(agyDir, 'watch-sync.json')

    const inst = spawnSync(INSTALL_SH, ['--skip-plugin'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome }
    })
    assert.equal(inst.status, 0, inst.stderr)
    assert.equal(fs.existsSync(syncHelperPath), true)

    // Simulate user-created watch-sync.json
    fs.writeFileSync(watchConfigPath, JSON.stringify({ enabled: true, url: 'https://x.workers.dev', token: 't' }))

    const uninst = spawnSync(UNINSTALL_SH, ['--skip-plugin'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: testHome }
    })
    assert.equal(uninst.status, 0, uninst.stderr)
    assert.equal(fs.existsSync(syncHelperPath), false)
    assert.equal(fs.existsSync(watchConfigPath), true)
  })
})

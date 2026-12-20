import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  MCP_DEFAULT_PORT,
  buildMcpCliArgs,
  deriveMcpHealthUrl,
  isFastMcpCrash,
  isKeyRotationOutput,
  looksLikeMissingKeyOwner,
  looksLikePermissionError,
  looksLikeUninitializedDatabase,
  nextMcpKeyRetryDelayMs,
  nextMcpRestartDelayMs,
  resolveMcpKeyFilePath,
  resolveMcpPort,
  shouldStartMcp,
} from '../dev-mcp.mjs'

test('shouldStartMcp defaults to on', () => {
  assert.equal(shouldStartMcp({ args: [], env: {} }), true)
})

test('shouldStartMcp is disabled for app-only runs regardless of flags', () => {
  assert.equal(shouldStartMcp({ args: ['--with-mcp'], env: {}, appOnly: true }), false)
})

test('shouldStartMcp honors --no-mcp over env and default', () => {
  assert.equal(shouldStartMcp({ args: ['--no-mcp'], env: { OM_DEV_WITH_MCP: '1' } }), false)
})

test('shouldStartMcp lets --with-mcp win over a disabling env', () => {
  assert.equal(shouldStartMcp({ args: ['--with-mcp'], env: { OM_DEV_WITH_MCP: '0' } }), true)
})

test('shouldStartMcp reads OM_DEV_WITH_MCP tokens', () => {
  for (const token of ['0', 'false', 'no', 'off', ' OFF ']) {
    assert.equal(shouldStartMcp({ args: [], env: { OM_DEV_WITH_MCP: token } }), false, token)
  }
  for (const token of ['1', 'true', 'yes', 'on']) {
    assert.equal(shouldStartMcp({ args: [], env: { OM_DEV_WITH_MCP: token } }), true, token)
  }
})

test('hybrid Compose maps only non-root Linux developers to the bind-mount owner', async () => {
  const { hybridComposeEnv } = await import('../../packages/starter/src/infra.mjs')
  assert.equal(hybridComposeEnv({}, 'linux', 12345, 23456).OM_HYBRID_OPENCODE_USER, '12345:23456')
  assert.equal(hybridComposeEnv({}, 'linux', 0, 0).OM_HYBRID_OPENCODE_USER, 'opencode')
  assert.equal(hybridComposeEnv({}, 'darwin', 501, 20).OM_HYBRID_OPENCODE_USER, 'opencode')
})

test('OpenCode starts with a private Linux key owned by a different uid from the image account', {
  skip: !process.env.OM_TEST_OPENCODE_IMAGE,
}, async () => {
  const { execFileSync } = await import('node:child_process')
  const { hybridComposeEnv } = await import('../../packages/starter/src/infra.mjs')
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const config = JSON.parse(execFileSync('docker', [
    'compose', '--env-file', '/dev/null', '--project-directory', root, '-f', 'starters/docker/compose.infra.yml',
    'config', '--format', 'json',
  ], { cwd: root, env: hybridComposeEnv({ PATH: process.env.PATH, HOME: process.env.HOME }, 'linux', 12345, 23456), encoding: 'utf8', timeout: 10000 }))
  const service = config.services.opencode
  assert.equal(service.user, '12345:23456')
  assert.ok(service.volumes.some(volume => volume.target === '/run/mcp-shared' && volume.read_only))
  const startup = service.volumes.find(volume => volume.target === '/home/opencode/entrypoint.sh')
  assert.ok(startup?.read_only)
  assert.deepEqual(service.entrypoint, ['/bin/bash', startup.target])
  const output = execFileSync('docker', [
    'run', '--rm', '--network', 'none', '--user', service.user, '--entrypoint', '/bin/bash',
    '--tmpfs', '/run/mcp-shared:uid=12345,gid=23456,mode=0700',
    '--mount', `type=bind,src=${startup.source},dst=${startup.target},readonly`,
    '-e', `MCP_SERVER_API_KEY_FILE=${service.environment.MCP_SERVER_API_KEY_FILE}`,
    '-e', 'OPENCODE_SERVER_PASSWORD=synthetic-fixture-only', '-e', 'OPENCODE_MCP_KEY_WAIT_SECONDS=1',
    process.env.OM_TEST_OPENCODE_IMAGE, '-ec', `
      test "$(id -u)" != "$(id -u opencode)"
      umask 077
      echo synthetic-private-key > "$MCP_SERVER_API_KEY_FILE"
      test "$(stat -c %a "$MCP_SERVER_API_KEY_FILE")" = 600
      bash /home/opencode/entrypoint.sh > /tmp/startup.log 2>&1 &
      pid=$!
      trap 'kill "$pid" 2>/dev/null || true' EXIT
      for attempt in {1..30}; do
        if curl -fsS -u "opencode:$OPENCODE_SERVER_PASSWORD" http://localhost:4096/global/health >/dev/null 2>&1; then
          grep -q 'MCP API key loaded from file' /tmp/startup.log
          grep -qF -f "$MCP_SERVER_API_KEY_FILE" /tmp/tmp.*/.config/opencode/opencode.jsonc
          echo healthy
          exit 0
        fi
        sleep 0.3
      done
      exit 1
    `,
  ], { encoding: 'utf8', timeout: 18000 })
  assert.match(output, /healthy/)
})

test('shouldStartMcp falls back to on for unrecognized env tokens', () => {
  assert.equal(shouldStartMcp({ args: [], env: { OM_DEV_WITH_MCP: 'banana' } }), true)
})

test('resolveMcpPort parses MCP_PORT and rejects invalid values', () => {
  assert.equal(resolveMcpPort({}), MCP_DEFAULT_PORT)
  assert.equal(resolveMcpPort({ MCP_PORT: '4123' }), 4123)
  assert.equal(resolveMcpPort({ MCP_PORT: 'nope' }), MCP_DEFAULT_PORT)
  assert.equal(resolveMcpPort({ MCP_PORT: '0' }), MCP_DEFAULT_PORT)
  assert.equal(resolveMcpPort({ MCP_PORT: '70000' }), MCP_DEFAULT_PORT)
})

test('resolveMcpKeyFilePath defaults under .mercato/mcp-shared and honors the env override', () => {
  const cwd = path.join(path.sep, 'srv', 'repo')
  assert.equal(
    resolveMcpKeyFilePath({}, cwd),
    path.join(cwd, '.mercato', 'mcp-shared', 'mcp-api-key'),
  )
  assert.equal(
    resolveMcpKeyFilePath({ MCP_SERVER_API_KEY_FILE: 'custom/key' }, cwd),
    path.resolve(cwd, 'custom/key'),
  )
  const absolute = path.join(path.sep, 'run', 'mcp', 'key')
  assert.equal(resolveMcpKeyFilePath({ MCP_SERVER_API_KEY_FILE: absolute }, cwd), absolute)
})

test('nextMcpRestartDelayMs backs off exponentially and caps at 60s', () => {
  assert.equal(nextMcpRestartDelayMs(0), 5_000)
  assert.equal(nextMcpRestartDelayMs(1), 10_000)
  assert.equal(nextMcpRestartDelayMs(2), 20_000)
  assert.equal(nextMcpRestartDelayMs(10), 60_000)
  assert.equal(nextMcpRestartDelayMs(-3), 5_000)
})

test('nextMcpKeyRetryDelayMs backs off 30s → 60s → 120s cap', () => {
  assert.equal(nextMcpKeyRetryDelayMs(0), 30_000)
  assert.equal(nextMcpKeyRetryDelayMs(1), 60_000)
  assert.equal(nextMcpKeyRetryDelayMs(2), 120_000)
  assert.equal(nextMcpKeyRetryDelayMs(9), 120_000)
})

test('isFastMcpCrash classifies by uptime', () => {
  assert.equal(isFastMcpCrash(1_000), true)
  assert.equal(isFastMcpCrash(59_999), true)
  assert.equal(isFastMcpCrash(60_000), false)
  assert.equal(isFastMcpCrash(-1), false)
})

test('buildMcpCliArgs routes through the app workspace in monorepo mode', () => {
  assert.deepEqual(
    buildMcpCliArgs(['mcp:serve-http', '--port', '3001'], { isMonorepo: true }),
    ['workspace', '@open-mercato/app', 'mercato', 'ai_assistant', 'mcp:serve-http', '--port', '3001'],
  )
  assert.deepEqual(
    buildMcpCliArgs(['mcp:ensure-api-key', '--file', 'x'], { isMonorepo: false }),
    ['mercato', 'ai_assistant', 'mcp:ensure-api-key', '--file', 'x'],
  )
})

test('deriveMcpHealthUrl points at localhost health endpoint', () => {
  assert.equal(deriveMcpHealthUrl(3001), 'http://localhost:3001/health')
})

test('output classifiers detect rotation, permission, and uninitialized-database lines', () => {
  assert.equal(isKeyRotationOutput(['[mcp:ensure-api-key] New key created (id=1, prefix=omk_)']), true)
  assert.equal(isKeyRotationOutput(['[mcp:ensure-api-key] Existing key is valid (id=1, prefix=omk_)']), false)
  assert.equal(looksLikePermissionError(['EACCES: permission denied, open /repo/.mercato/mcp-shared/mcp-api-key']), true)
  assert.equal(looksLikePermissionError(['some other failure']), false)
  assert.equal(looksLikeUninitializedDatabase(['error: relation "api_keys" does not exist']), true)
  assert.equal(looksLikeUninitializedDatabase(['connect ECONNREFUSED 127.0.0.1:5432']), true)
  assert.equal(looksLikeUninitializedDatabase(['TypeError: boom']), false)
})

test('looksLikeMissingKeyOwner detects the owner-not-found throw', () => {
  assert.equal(
    looksLikeMissingKeyOwner(['[internal] MCP API key owner not found: no active user with email "superadmin@acme.com".']),
    true,
  )
  assert.equal(looksLikeMissingKeyOwner(['Run "mercato init" first or pass --email pointing at an existing admin user.']), true)
  // "Run mercato init" is an owner-resolution failure, not a bare DB-not-ready signal.
  assert.equal(looksLikeUninitializedDatabase(['Run "mercato init" first']), false)
  assert.equal(looksLikeMissingKeyOwner(['connect ECONNREFUSED 127.0.0.1:5432']), false)
})

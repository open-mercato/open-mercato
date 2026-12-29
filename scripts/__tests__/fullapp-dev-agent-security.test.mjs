import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { devNull } from 'node:os'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const devComposeFiles = [
  'starters/docker/compose.fullapp.dev.yml',
  'docker-compose.fullapp.dev.yml',
  'packages/create-app/template/docker-compose.fullapp.dev.yml',
]
const allComposeFiles = [
  'starters/docker/compose.infra.yml',
  'docker-compose.yml',
  'packages/create-app/template/docker-compose.yml',
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
  ...devComposeFiles,
]
const composeAvailable = spawnSync('docker', ['compose', 'version'], { timeout: 10000 }).status === 0

function resolveCompose(file, extraEnv = {}) {
  return spawnSync('docker', [
    'compose', '--env-file', devNull, '--project-directory', repoRoot,
    '--profile', '*', '-f', file, 'config', '--format', 'json',
  ], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      JWT_SECRET: 'test-only-compose-jwt-secret',
      POSTGRES_PASSWORD: 'test-only-compose-postgres-password',
      MEILISEARCH_MASTER_KEY: 'test-only-compose-meilisearch-key',
      PLATFORM_PORTAL_BASE_URL: 'http://localhost:3000',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 20000,
  })
}

for (const file of allComposeFiles) {
  test(`${file} no longer declares an opencode sidecar service`, () => {
    const content = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(content, /^\s+opencode:\s*$/m)
    assert.doesNotMatch(content, /OPENCODE_/)
  })
}

for (const file of devComposeFiles) {
  test(`${file} resolves loopback host ports for all published services`, { skip: !composeAvailable }, () => {
    const result = resolveCompose(file)
    assert.equal(result.status, 0, result.stderr)
    const config = JSON.parse(result.stdout)
    assert.equal(config.services.opencode, undefined)
    for (const service of Object.values(config.services)) {
      for (const port of service.ports ?? []) assert.equal(port.host_ip, '127.0.0.1')
    }
  })
}

for (const file of [
  ...devComposeFiles,
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]) {
  test(`${file} forwards MCP_SERVER_API_KEY and binds MCP_HTTP_HOST=0.0.0.0 on the internal compose network`, { skip: !composeAvailable }, () => {
    const key = 'test-only-mcp-transport-key'
    const result = resolveCompose(file, { MCP_SERVER_API_KEY: key })
    assert.equal(result.status, 0, result.stderr)
    const { mcp } = JSON.parse(result.stdout).services
    assert.equal(mcp.environment.MCP_SERVER_API_KEY, key)
    assert.equal(mcp.environment.MCP_HTTP_HOST, '0.0.0.0')
    assert.equal(mcp.environment.MCP_SERVER_API_KEY_FILE, '/run/mcp-shared/mcp-api-key')
  })
}

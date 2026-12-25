import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const COMPOSE_BIN = process.env.DOCKER_COMPOSE_BIN || 'docker'
const COMPOSE_ARGS = process.env.DOCKER_COMPOSE_BIN ? [] : ['compose']
const composeVersion = spawnSync(COMPOSE_BIN, [...COMPOSE_ARGS, 'version', '--short'], {
  encoding: 'utf8',
  timeout: 30_000,
})
const composeUnavailable = composeVersion.error?.code === 'ENOENT' || composeVersion.status !== 0
const skipReason = composeUnavailable && !process.env.DOCKER_COMPOSE_BIN
  ? 'Docker Compose is unavailable; set DOCKER_COMPOSE_BIN to a standalone Compose v2 binary'
  : false

function runComposeConfig(files, env = {}) {
  return spawnSync(COMPOSE_BIN, [
    ...COMPOSE_ARGS,
    '--project-directory', ROOT,
    '--env-file', process.platform === 'win32' ? 'NUL' : '/dev/null',
    ...files.flatMap((file) => ['-f', file]),
    'config', '--format', 'json',
  ], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
      ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
      APP_URL: 'https://app.example.test',
      JWT_SECRET: 'compose-regression-jwt-secret-not-for-deployment',
      POSTGRES_PASSWORD: 'compose-regression-postgres-password',
      MEILISEARCH_MASTER_KEY: 'compose-regression-meili-master-key',
      OPENCODE_PASSWORD: 'compose-regression-opencode-password-not-for-deployment',
      DOMAIN_CHECK_SECRET: 'compose-regression-domain-secret-not-for-deployment',
      ...env,
    },
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
}

function composeConfig(files, env = {}) {
  const result = runComposeConfig(files, env)
  assert.equal(result.status, 0, result.error?.message || result.stderr)
  return JSON.parse(result.stdout)
}

for (const directory of ['starters/docker', '.']) {
  const prefix = directory === '.' ? 'docker-compose' : `${directory}/compose`
  const base = `${prefix}.fullapp.yml`
  const noMeili = `${prefix}.fullapp.no-meilisearch.yml`
  const traefik = `${prefix}.fullapp.traefik.yml`

  test(`${directory} default fullapp stack keeps meilisearch active and fail-closed`, { skip: skipReason }, () => {
    const failed = runComposeConfig([base], { MEILISEARCH_MASTER_KEY: '' })
    assert.notEqual(failed.status, 0, 'base fullapp must fail closed when MEILISEARCH_MASTER_KEY is empty')
    assert.match(failed.stderr, /MEILISEARCH_MASTER_KEY/)

    const { services } = composeConfig([base])
    assert.ok(services.meilisearch, 'meilisearch must remain active by default')
    assert.equal(services.meilisearch.environment.MEILI_ENV, 'production')
    for (const name of ['app', 'mcp']) {
      assert.equal(services[name].environment.MEILISEARCH_HOST, 'http://mercato-meilisearch-local:7700')
      assert.equal(services[name].environment.MEILISEARCH_API_KEY, 'compose-regression-meili-master-key')
      assert.equal(services[name].depends_on.meilisearch.condition, 'service_healthy')
      assert.equal(services[name].depends_on.meilisearch.required, false)
    }
  })

  test(`${directory} base fullapp allows overriding MEILISEARCH_HOST to empty`, { skip: skipReason }, () => {
    const { services } = composeConfig([base], { MEILISEARCH_HOST: '' })
    assert.equal(services.app.environment.MEILISEARCH_HOST, '')
    assert.equal(services.mcp.environment.MEILISEARCH_HOST, '')
  })

  test(`${directory} no-meilisearch overlay omits meilisearch and clears search env on app and mcp`, { skip: skipReason }, () => {
    const { services } = composeConfig([base, noMeili], { MEILISEARCH_MASTER_KEY: 'unused' })
    assert.equal(services.meilisearch, undefined, 'meilisearch must be omitted when no-meilisearch overlay is applied')
    for (const name of ['app', 'mcp']) {
      assert.equal(services[name].environment.MEILISEARCH_HOST, '')
      assert.equal(services[name].environment.MEILISEARCH_API_KEY, '')
      assert.equal(services[name].environment.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS, 'true')
      assert.equal(services[name].depends_on.meilisearch.required, false)
    }

    const explicitFalse = composeConfig([base, noMeili], {
      MEILISEARCH_MASTER_KEY: 'unused',
      OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS: 'false',
    }).services
    assert.equal(explicitFalse.app.environment.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS, 'false')
    assert.equal(explicitFalse.mcp.environment.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS, 'false')
  })

  test(`${directory} no-meilisearch overlay stacks cleanly with traefik overlay`, { skip: skipReason }, () => {
    const { services } = composeConfig([base, noMeili, traefik], { MEILISEARCH_MASTER_KEY: 'unused' })
    assert.equal(services.meilisearch, undefined)
    assert.ok(services.traefik, 'traefik must stay active when stacked with no-meilisearch')
    assert.equal(services.app.environment.MEILISEARCH_HOST, '')
    assert.equal(services.app.environment.MEILISEARCH_API_KEY, '')
  })
}

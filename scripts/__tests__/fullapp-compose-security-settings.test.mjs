import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const COMPOSE_BIN = process.env.DOCKER_COMPOSE_BIN || 'docker'
const COMPOSE_ARGS = process.env.DOCKER_COMPOSE_BIN ? [] : ['compose']
const composeVersion = spawnSync(COMPOSE_BIN, [...COMPOSE_ARGS, 'version', '--short'], {
  encoding: 'utf8',
  timeout: 30_000,
})
const composeUnavailable = composeVersion.error?.code === 'ENOENT' || composeVersion.status !== 0
const skipReason = composeUnavailable && !process.env.DOCKER_COMPOSE_BIN
  ? 'Docker Compose is unavailable; set DOCKER_COMPOSE_BIN to a standalone Compose binary'
  : false

const FULLAPP_PROD_COMPOSE_FILES = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]

const FULLAPP_DEV_COMPOSE_FILES = [
  'starters/docker/compose.fullapp.dev.yml',
  'docker-compose.fullapp.dev.yml',
  'packages/create-app/template/docker-compose.fullapp.dev.yml',
]

const ALL_FULLAPP_COMPOSE_FILES = [
  ...FULLAPP_PROD_COMPOSE_FILES,
  ...FULLAPP_DEV_COMPOSE_FILES,
]

const TRAEFIK_OVERLAY_FILES = [
  'starters/docker/compose.fullapp.traefik.yml',
  'docker-compose.fullapp.traefik.yml',
]

const SECURITY_GUIDE_ENV_VARS = [
  'RATE_LIMIT_TRUST_PROXY_DEPTH',
  'OM_AUTH_SIGN_IN_DURABLE_EVENTS',
  'OM_ENABLE_ENTERPRISE_MODULES_SECURITY',
]

// Production full-app Compose files must keep forwarding security settings
// referenced by deployment/hardening guides so new ones are not dropped.
const PROD_SECURITY_GUIDE_ENV_VARS = [
  ...SECURITY_GUIDE_ENV_VARS,
  'RATE_LIMIT_STRATEGY',
  'TENANT_DATA_ENCRYPTION',
  'LOOKUP_HASH_PEPPER',
  'OM_ENCRYPTION_REQUIRE_DEDICATED_LOOKUP_PEPPER',
  'JWT_SECRET',
  'CONSENT_INTEGRITY_SECRET',
]

const BASE_REQUIRED_ENV = {
  JWT_SECRET: 'test-only-compose-jwt-secret-not-for-deployment',
  POSTGRES_PASSWORD: 'test-only-compose-postgres-password',
  MEILISEARCH_MASTER_KEY: 'test-only-compose-meilisearch-master-key',
  DOMAIN_CHECK_SECRET: 'test-only-compose-domain-check-secret',
  PLATFORM_PORTAL_BASE_URL: 'https://portal.example.test',
  PLATFORM_PRIMARY_HOST: 'app.example.test',
  APP_URL: 'https://app.example.test',
}

function runComposeConfig(files, env = {}) {
  const result = spawnSync(COMPOSE_BIN, [
    ...COMPOSE_ARGS,
    '--project-directory', ROOT,
    '--env-file', os.devNull,
    ...files.flatMap((file) => ['-f', path.join(ROOT, file)]),
    'config', '--format', 'json',
  ], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
      ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...BASE_REQUIRED_ENV,
      ...env,
    },
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  assert.equal(result.status, 0, `${files.join(' + ')}: docker compose config failed: ${result.error?.message || result.stderr}`)
  return JSON.parse(result.stdout)
}

function collectBuildArgs(buildArgs) {
  if (Array.isArray(buildArgs)) {
    return Object.fromEntries(
      buildArgs.map((entry) => {
        const idx = String(entry).indexOf('=')
        return idx === -1 ? [String(entry), ''] : [String(entry).slice(0, idx), String(entry).slice(idx + 1)]
      }),
    )
  }
  return buildArgs ?? {}
}

for (const relPath of ALL_FULLAPP_COMPOSE_FILES) {
  test(`${relPath} declares the three security settings and security build arg on app`, () => {
    const doc = parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'))
    const app = doc.services?.app
    assert.ok(app, `${relPath} must define the app service`)

    const buildArgs = collectBuildArgs(app.build?.args)
    assert.equal(
      buildArgs.OM_ENABLE_ENTERPRISE_MODULES_SECURITY,
      '${OM_ENABLE_ENTERPRISE_MODULES_SECURITY:-false}',
      `${relPath} must pass OM_ENABLE_ENTERPRISE_MODULES_SECURITY as a build arg defaulting to false`,
    )

    const env = app.environment ?? {}
    assert.equal(
      env.RATE_LIMIT_TRUST_PROXY_DEPTH,
      '${RATE_LIMIT_TRUST_PROXY_DEPTH:-0}',
      `${relPath} must forward RATE_LIMIT_TRUST_PROXY_DEPTH defaulting to 0`,
    )
    assert.equal(
      env.OM_AUTH_SIGN_IN_DURABLE_EVENTS,
      '${OM_AUTH_SIGN_IN_DURABLE_EVENTS:-false}',
      `${relPath} must forward OM_AUTH_SIGN_IN_DURABLE_EVENTS defaulting to false`,
    )
    assert.equal(
      env.OM_ENABLE_ENTERPRISE_MODULES_SECURITY,
      '${OM_ENABLE_ENTERPRISE_MODULES_SECURITY:-false}',
      `${relPath} must forward OM_ENABLE_ENTERPRISE_MODULES_SECURITY defaulting to false`,
    )
  })

  test(`${relPath} renders defaults and overrides for security settings via docker compose config`, { skip: skipReason }, () => {
    const defaults = runComposeConfig([relPath])
    assert.equal(defaults.services.app.environment.RATE_LIMIT_TRUST_PROXY_DEPTH, '0')
    assert.equal(defaults.services.app.environment.OM_AUTH_SIGN_IN_DURABLE_EVENTS, 'false')
    assert.equal(defaults.services.app.environment.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'false')
    assert.equal(defaults.services.app.build.args.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'false')

    const configured = runComposeConfig([relPath], {
      RATE_LIMIT_TRUST_PROXY_DEPTH: '2',
      OM_AUTH_SIGN_IN_DURABLE_EVENTS: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_SECURITY: 'true',
    })
    assert.equal(configured.services.app.environment.RATE_LIMIT_TRUST_PROXY_DEPTH, '2')
    assert.equal(configured.services.app.environment.OM_AUTH_SIGN_IN_DURABLE_EVENTS, 'true')
    assert.equal(configured.services.app.environment.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'true')
    assert.equal(configured.services.app.build.args.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'true')
  })
}

for (const relPath of FULLAPP_PROD_COMPOSE_FILES) {
  test(`${relPath} forwards every documented production security setting to app`, { skip: skipReason }, () => {
    const config = runComposeConfig([relPath])
    const env = config.services.app.environment
    for (const variable of PROD_SECURITY_GUIDE_ENV_VARS) {
      assert.ok(
        Object.hasOwn(env, variable),
        `${relPath} must pass ${variable} to the app service`,
      )
    }
  })
}

for (const relPath of TRAEFIK_OVERLAY_FILES) {
  test(`${relPath} defaults RATE_LIMIT_TRUST_PROXY_DEPTH to 1 on app`, () => {
    const doc = parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'), { logLevel: 'silent' })
    assert.equal(
      doc.services?.app?.environment?.RATE_LIMIT_TRUST_PROXY_DEPTH,
      '${RATE_LIMIT_TRUST_PROXY_DEPTH:-1}',
      `${relPath} must default RATE_LIMIT_TRUST_PROXY_DEPTH to 1 behind bundled Traefik`,
    )
  })
}

for (const [label, files] of [
  ['starters/docker production + traefik', ['starters/docker/compose.fullapp.yml', 'starters/docker/compose.fullapp.traefik.yml']],
  ['root production + traefik', ['docker-compose.fullapp.yml', 'docker-compose.fullapp.traefik.yml']],
  ['starters/docker development + traefik', ['starters/docker/compose.fullapp.dev.yml', 'starters/docker/compose.fullapp.traefik.yml', 'starters/docker/compose.fullapp.traefik.dev.yml']],
  ['root development + traefik', ['docker-compose.fullapp.dev.yml', 'docker-compose.fullapp.traefik.yml', 'docker-compose.fullapp.traefik.dev.yml']],
]) {
  test(`${label} sets RATE_LIMIT_TRUST_PROXY_DEPTH=1 by default and honors overrides`, { skip: skipReason }, () => {
    const defaults = runComposeConfig(files)
    assert.equal(defaults.services.app.environment.RATE_LIMIT_TRUST_PROXY_DEPTH, '1')
    assert.equal(defaults.services.app.environment.OM_AUTH_SIGN_IN_DURABLE_EVENTS, 'false')
    assert.equal(defaults.services.app.environment.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'false')

    const multiHop = runComposeConfig(files, {
      RATE_LIMIT_TRUST_PROXY_DEPTH: '2',
      OM_AUTH_SIGN_IN_DURABLE_EVENTS: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_SECURITY: 'true',
    })
    assert.equal(multiHop.services.app.environment.RATE_LIMIT_TRUST_PROXY_DEPTH, '2')
    assert.equal(multiHop.services.app.environment.OM_AUTH_SIGN_IN_DURABLE_EVENTS, 'true')
    assert.equal(multiHop.services.app.environment.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'true')
    assert.equal(multiHop.services.app.build.args.OM_ENABLE_ENTERPRISE_MODULES_SECURITY, 'true')

    const explicitZero = runComposeConfig(files, { RATE_LIMIT_TRUST_PROXY_DEPTH: '0' })
    assert.equal(explicitZero.services.app.environment.RATE_LIMIT_TRUST_PROXY_DEPTH, '0')
  })
}

for (const [relPath, expectedStages] of [
  ['Dockerfile', ['builder', 'dev-build', 'dev']],
  ['packages/create-app/template/Dockerfile', ['module-build', 'dev']],
]) {
  test(`${relPath} declares OM_ENABLE_ENTERPRISE_MODULES_SECURITY build arg in every module-build/dev stage`, () => {
    const content = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
    const stageSections = content.split(/^FROM\s+/m).slice(1)
    const stages = new Map()
    for (const section of stageSections) {
      const header = section.split('\n', 1)[0] ?? ''
      const match = header.match(/\s+AS\s+([A-Za-z0-9._-]+)/i)
      if (match) stages.set(match[1], section)
    }

    for (const stageName of expectedStages) {
      const body = stages.get(stageName)
      assert.ok(body, `${relPath} must define stage ${stageName}`)
      assert.match(
        body,
        /^ARG OM_ENABLE_ENTERPRISE_MODULES_SECURITY=false$/m,
        `${relPath} stage ${stageName} must declare ARG OM_ENABLE_ENTERPRISE_MODULES_SECURITY=false`,
      )
      assert.match(
        body,
        /OM_ENABLE_ENTERPRISE_MODULES_SECURITY=\$\{OM_ENABLE_ENTERPRISE_MODULES_SECURITY\}/,
        `${relPath} stage ${stageName} must export ENV OM_ENABLE_ENTERPRISE_MODULES_SECURITY`,
      )
    }
  })
}

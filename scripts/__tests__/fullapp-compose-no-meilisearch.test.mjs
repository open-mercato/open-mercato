import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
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

function resolveLocalProbeImage() {
  if (composeUnavailable) return null
  const dockerInfo = spawnSync('docker', ['info'], { encoding: 'utf8', timeout: 10_000 })
  if (dockerInfo.status !== 0) return null
  const candidates = [
    process.env.OM_COMPOSE_TEST_IMAGE,
    process.env.OM_COMPOSE_ENCRYPTION_TEST_IMAGE,
    'alpine:latest',
    'busybox:latest',
    'redis:7-alpine',
    'node:24-alpine',
    'node:22-slim',
  ].filter(Boolean)
  for (const image of candidates) {
    const inspected = spawnSync('docker', ['image', 'inspect', image], { encoding: 'utf8', timeout: 10_000 })
    if (inspected.status === 0) return image
  }
  return null
}

const liveProbeImage = resolveLocalProbeImage()
const liveProbeSkipReason = liveProbeImage
  ? false
  : 'Docker daemon or a local lightweight probe image is unavailable; set OM_COMPOSE_TEST_IMAGE to a local POSIX-shell image'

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
      PLATFORM_PORTAL_BASE_URL: 'https://portal.example.test',
      PLATFORM_PRIMARY_HOST: 'app.example.test',
      DOMAIN_CHECK_SECRET: 'compose-regression-domain-secret-not-for-deployment',
      PLATFORM_PORTAL_BASE_URL: 'https://portal.example.test',
      PLATFORM_PRIMARY_HOST: 'app.example.test',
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

  test(`${directory} default fullapp stack keeps meilisearch active, mandatory, and fail-closed`, { skip: skipReason }, () => {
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
      assert.equal(
        services[name].depends_on.meilisearch.required,
        true,
        `${base} ${name}.depends_on.meilisearch must stay required in the default stack`,
      )
    }
  })

  test(`${directory} base fullapp allows overriding MEILISEARCH_HOST to empty`, { skip: skipReason }, () => {
    const { services } = composeConfig([base], { MEILISEARCH_HOST: '' })
    assert.equal(services.app.environment.MEILISEARCH_HOST, '')
    assert.equal(services.mcp.environment.MEILISEARCH_HOST, '')
  })

  test(`${directory} no-meilisearch overlay omits meilisearch, relaxes only meilisearch depends_on, and clears search env`, { skip: skipReason }, () => {
    const { services } = composeConfig([base, noMeili], { MEILISEARCH_MASTER_KEY: 'unused' })
    assert.equal(services.meilisearch, undefined, 'meilisearch must be omitted when no-meilisearch overlay is applied')
    for (const name of ['app', 'mcp']) {
      assert.equal(services[name].environment.MEILISEARCH_HOST, '')
      assert.equal(services[name].environment.MEILISEARCH_API_KEY, '')
      assert.equal(services[name].environment.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS, 'true')
      assert.equal(services[name].depends_on.meilisearch.condition, 'service_healthy')
      assert.equal(services[name].depends_on.meilisearch.required, false)
      assert.equal(services[name].depends_on['encryption-preflight'].required, true)
      assert.equal(services[name].depends_on.postgres.required, true)
      assert.equal(services[name].depends_on.redis.required, true)
    }
    assert.equal(services.mcp.depends_on.app.required, true)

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
    assert.equal(services.app.depends_on.meilisearch.required, false)
  })

  test(`${directory} live Compose probe blocks dependents when default meilisearch is unhealthy and allows startup with no-meilisearch overlay`, { skip: liveProbeSkipReason }, () => {
    const baseConfig = composeConfig([base])
    const overlayConfig = composeConfig([base, noMeili], { MEILISEARCH_MASTER_KEY: 'unused' })

    for (const dependentName of ['app', 'mcp']) {
      // 1. Default stack: unhealthy meilisearch MUST prevent dependent from starting.
      const defaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-meili-default-probe-'))
      const defaultProject = `om-meili-def-${randomBytes(5).toString('hex')}`
      const defaultComposePath = path.join(defaultDir, 'compose.json')
      fs.writeFileSync(defaultComposePath, JSON.stringify({
        services: {
          meilisearch: {
            image: liveProbeImage,
            network_mode: 'none',
            entrypoint: ['sh', '-c'],
            command: ['sleep 60'],
            healthcheck: {
              test: ['CMD-SHELL', 'exit 1'],
              interval: '1s',
              timeout: '1s',
              retries: 1,
              start_period: '0s',
            },
          },
          [dependentName]: {
            image: liveProbeImage,
            network_mode: 'none',
            depends_on: {
              meilisearch: baseConfig.services[dependentName].depends_on.meilisearch,
            },
            entrypoint: ['sh', '-c'],
            command: ['echo dependent-probe-started'],
          },
        },
      }))
      const runDefault = (cmd) => spawnSync(COMPOSE_BIN, [
        ...COMPOSE_ARGS, '--project-name', defaultProject, '-f', defaultComposePath, ...cmd,
      ], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' })
      try {
        const res = runDefault(['run', '--rm', '--pull', 'never', dependentName])
        assert.equal(res.error, undefined, `${base} (${dependentName}): compose probe must settle`)
        assert.notEqual(
          res.status,
          0,
          `${base} (${dependentName}): unhealthy meilisearch must fail startup in default stack`,
        )
        assert.doesNotMatch(
          res.stdout,
          /dependent-probe-started/,
          `${base} (${dependentName}): dependent must not start when meilisearch is unhealthy`,
        )
      } finally {
        runDefault(['down', '--volumes', '--remove-orphans'])
        fs.rmSync(defaultDir, { recursive: true, force: true })
      }

      // 2. No-meilisearch overlay: profiled-out meilisearch is not started and dependent starts cleanly.
      const overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-meili-overlay-probe-'))
      const overlayProject = `om-meili-ovr-${randomBytes(5).toString('hex')}`
      const overlayComposePath = path.join(overlayDir, 'compose.json')
      fs.writeFileSync(overlayComposePath, JSON.stringify({
        services: {
          meilisearch: {
            image: liveProbeImage,
            network_mode: 'none',
            profiles: ['meilisearch-disabled'],
            entrypoint: ['sh', '-c'],
            command: ['sleep 60'],
            healthcheck: {
              test: ['CMD-SHELL', 'exit 1'],
              interval: '1s',
              timeout: '1s',
              retries: 1,
              start_period: '0s',
            },
          },
          [dependentName]: {
            image: liveProbeImage,
            network_mode: 'none',
            depends_on: {
              meilisearch: overlayConfig.services[dependentName].depends_on.meilisearch,
            },
            entrypoint: ['sh', '-c'],
            command: ['echo dependent-probe-started'],
          },
        },
      }))
      const runOverlay = (cmd) => spawnSync(COMPOSE_BIN, [
        ...COMPOSE_ARGS, '--project-name', overlayProject, '-f', overlayComposePath, ...cmd,
      ], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' })
      try {
        const res = runOverlay(['run', '--rm', '--pull', 'never', dependentName])
        assert.equal(res.error, undefined, `${noMeili} (${dependentName}): compose overlay probe must settle`)
        assert.equal(
          res.status,
          0,
          `${noMeili} (${dependentName}): overlay must allow dependent startup without meilisearch (${res.stderr})`,
        )
        assert.match(res.stdout, /dependent-probe-started/)
        const ps = runOverlay(['ps', '-a', '--services'])
        assert.equal(ps.stdout.trim(), '', 'meilisearch must not be created under no-meilisearch overlay')
      } finally {
        runOverlay(['down', '--volumes', '--remove-orphans'])
        fs.rmSync(overlayDir, { recursive: true, force: true })
      }
    }
  })
}

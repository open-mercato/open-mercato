import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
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
  ? 'Docker Compose is unavailable; set DOCKER_COMPOSE_BIN to a standalone Compose binary'
  : false

const FULLAPP_STACK_FILES = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'starters/docker/compose.fullapp.dev.yml',
  'docker-compose.fullapp.dev.yml',
]

const TRAEFIK_OVERLAY_FILES = [
  'starters/docker/compose.fullapp.traefik.yml',
  'docker-compose.fullapp.traefik.yml',
]

const BASE_REQUIRED_ENV = {
  JWT_SECRET: 'test-only-compose-jwt-secret-not-for-deployment',
  POSTGRES_PASSWORD: 'test-only-compose-postgres-password',
  MEILISEARCH_MASTER_KEY: 'test-only-compose-meilisearch-master-key',
  OPENCODE_PASSWORD: 'test-only-compose-opencode-password',
  DOMAIN_CHECK_SECRET: 'test-only-compose-domain-check-secret',
}

function runComposeConfig(files, env = {}) {
  return spawnSync(COMPOSE_BIN, [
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
}

for (const relPath of FULLAPP_STACK_FILES) {
  test(`${relPath} removes openmercato.com defaults and requires PLATFORM_PORTAL_BASE_URL`, () => {
    const content = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
    const portalLine = content.match(/^\s*PLATFORM_PORTAL_BASE_URL:.*$/m)?.[0]
    const domainsLine = content.match(/^\s*PLATFORM_DOMAINS:.*$/m)?.[0]

    assert.ok(portalLine, `${relPath} must declare PLATFORM_PORTAL_BASE_URL`)
    assert.ok(domainsLine, `${relPath} must declare PLATFORM_DOMAINS`)
    assert.match(portalLine, /\$\{PLATFORM_PORTAL_BASE_URL:\?[^}]+\}/)
    assert.doesNotMatch(portalLine, /openmercato\.com/i)
    assert.doesNotMatch(domainsLine, /openmercato\.com/i)
  })

  test(`${relPath} fails compose config when PLATFORM_PORTAL_BASE_URL is unset or empty`, { skip: skipReason }, () => {
    for (const override of [{}, { PLATFORM_PORTAL_BASE_URL: '' }]) {
      const result = runComposeConfig([relPath], override)
      assert.notEqual(result.status, 0, `${relPath} must refuse to render without PLATFORM_PORTAL_BASE_URL`)
      assert.match(result.stderr, /PLATFORM_PORTAL_BASE_URL/)
    }
  })

  test(`${relPath} renders PLATFORM_PORTAL_BASE_URL and PLATFORM_DOMAINS safely when configured`, { skip: skipReason }, () => {
    const portalUrl = 'https://portal.shop.example.test'
    const minimal = runComposeConfig([relPath], { PLATFORM_PORTAL_BASE_URL: portalUrl })
    assert.equal(minimal.status, 0, minimal.error?.message || minimal.stderr)
    const minimalEnv = JSON.parse(minimal.stdout).services.app.environment
    assert.equal(minimalEnv.PLATFORM_PORTAL_BASE_URL, portalUrl)
    assert.equal(minimalEnv.PLATFORM_DOMAINS, 'localhost')
    assert.doesNotMatch(minimalEnv.PLATFORM_DOMAINS, /openmercato\.com/i)

    const withEmptyPrimaryHost = runComposeConfig([relPath], {
      PLATFORM_PORTAL_BASE_URL: portalUrl,
      PLATFORM_PRIMARY_HOST: '',
    })
    assert.equal(withEmptyPrimaryHost.status, 0, withEmptyPrimaryHost.error?.message || withEmptyPrimaryHost.stderr)
    assert.equal(JSON.parse(withEmptyPrimaryHost.stdout).services.app.environment.PLATFORM_DOMAINS, 'localhost')

    const withPrimaryHost = runComposeConfig([relPath], {
      PLATFORM_PORTAL_BASE_URL: portalUrl,
      PLATFORM_PRIMARY_HOST: 'shop.example.test',
    })
    assert.equal(withPrimaryHost.status, 0, withPrimaryHost.error?.message || withPrimaryHost.stderr)
    const primaryHostEnv = JSON.parse(withPrimaryHost.stdout).services.app.environment
    assert.equal(primaryHostEnv.PLATFORM_PORTAL_BASE_URL, portalUrl)
    assert.equal(primaryHostEnv.PLATFORM_DOMAINS, 'localhost,shop.example.test')

    const emptyDomainsWithPrimaryHost = runComposeConfig([relPath], {
      PLATFORM_PORTAL_BASE_URL: portalUrl,
      PLATFORM_DOMAINS: '',
      PLATFORM_PRIMARY_HOST: 'shop.example.test',
    })
    assert.equal(
      emptyDomainsWithPrimaryHost.status,
      0,
      emptyDomainsWithPrimaryHost.error?.message || emptyDomainsWithPrimaryHost.stderr,
    )
    assert.equal(
      JSON.parse(emptyDomainsWithPrimaryHost.stdout).services.app.environment.PLATFORM_DOMAINS,
      'localhost,shop.example.test',
    )

    const explicitDomains = runComposeConfig([relPath], {
      PLATFORM_PORTAL_BASE_URL: portalUrl,
      PLATFORM_PRIMARY_HOST: 'shop.example.test',
      PLATFORM_DOMAINS: 'localhost,custom.example.test',
    })
    assert.equal(explicitDomains.status, 0, explicitDomains.error?.message || explicitDomains.stderr)
    assert.equal(
      JSON.parse(explicitDomains.stdout).services.app.environment.PLATFORM_DOMAINS,
      'localhost,custom.example.test',
    )
  })
}

for (const relPath of TRAEFIK_OVERLAY_FILES) {
  test(`${relPath} removes openmercato.com default and requires PLATFORM_PRIMARY_HOST`, () => {
    const content = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
    const routerLine = content.match(/traefik\.http\.routers\.platform\.rule=.*$/m)?.[0]

    assert.ok(routerLine, `${relPath} must declare traefik.http.routers.platform.rule`)
    assert.match(routerLine, /\$\{PLATFORM_PRIMARY_HOST:\?[^}]+\}/)
    assert.doesNotMatch(routerLine, /openmercato\.com/i)
  })
}

for (const [label, files] of [
  ['starters/docker production + traefik', ['starters/docker/compose.fullapp.yml', 'starters/docker/compose.fullapp.traefik.yml']],
  ['root production + traefik', ['docker-compose.fullapp.yml', 'docker-compose.fullapp.traefik.yml']],
  ['starters/docker development + traefik', ['starters/docker/compose.fullapp.dev.yml', 'starters/docker/compose.fullapp.traefik.yml', 'starters/docker/compose.fullapp.traefik.dev.yml']],
  ['root development + traefik', ['docker-compose.fullapp.dev.yml', 'docker-compose.fullapp.traefik.yml', 'docker-compose.fullapp.traefik.dev.yml']],
]) {
  test(`${label} fails compose config when PLATFORM_PRIMARY_HOST is unset or empty`, { skip: skipReason }, () => {
    for (const override of [{}, { PLATFORM_PRIMARY_HOST: '' }]) {
      const result = runComposeConfig(files, {
        PLATFORM_PORTAL_BASE_URL: 'https://portal.shop.example.test',
        ...override,
      })
      assert.notEqual(result.status, 0, `${label} must refuse to render without PLATFORM_PRIMARY_HOST`)
      assert.match(result.stderr, /PLATFORM_PRIMARY_HOST/)
    }
  })

  test(`${label} renders platform router rule from PLATFORM_PRIMARY_HOST when configured`, { skip: skipReason }, () => {
    const primaryHost = 'shop.example.test'
    const portalUrl = `https://${primaryHost}`
    const result = runComposeConfig(files, {
      PLATFORM_PORTAL_BASE_URL: portalUrl,
      PLATFORM_PRIMARY_HOST: primaryHost,
    })
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    const { app } = JSON.parse(result.stdout).services
    assert.equal(app.labels['traefik.http.routers.platform.rule'], `Host(\`${primaryHost}\`)`)
    assert.equal(app.environment.PLATFORM_PORTAL_BASE_URL, portalUrl)
    assert.equal(app.environment.PLATFORM_DOMAINS, `localhost,${primaryHost}`)
  })
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const COMPOSE_FILES = [
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]
const FORWARDED_VARIABLES = [
  'CONSENT_INTEGRITY_SECRET',
  'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
  'DB_POOL_ACQUIRE_TIMEOUT',
  'DB_POOL_IDLE_TIMEOUT',
  'DB_POOL_MAX',
  'DB_POOL_MIN',
  'NEXTAUTH_SECRET',
  'NEXT_PUBLIC_QUEUE_STRATEGY',
  'OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING',
  'OM_INSTANCE_COUNT',
  'OM_MULTI_INSTANCE',
  'QUEUE_REDIS_URL',
  'QUEUE_STRATEGY',
  'RATE_LIMIT_STRATEGY',
  'REDIS_URL',
  'UV_THREADPOOL_SIZE',
]

function readAppService(relPath) {
  const content = fs.readFileSync(path.resolve(ROOT, relPath), 'utf8')
  const appStart = content.indexOf('\n  app:')
  const nextService = content.indexOf('\n  postgres:', appStart)

  assert.notStrictEqual(appStart, -1, `${relPath} must define the app service`)
  assert.notStrictEqual(nextService, -1, `${relPath} must define a service after app`)

  return content.slice(appStart, nextService)
}

for (const relPath of COMPOSE_FILES) {
  test(`${relPath} forwards production runtime configuration into the app service`, () => {
    const appService = readAppService(relPath)

    for (const variable of FORWARDED_VARIABLES) {
      assert.match(
        appService,
        new RegExp(`^\\s+${variable}:\\s+\\$\\{${variable}(?=[:}])`, 'm'),
        `${relPath} must forward ${variable} into the app container`,
      )
    }
  })
}

for (const relPath of [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]) {
  test(`${relPath} defaults DB_POOL_IDLE_TIMEOUT to 30000 and UV_THREADPOOL_SIZE to 16 on app`, () => {
    const appService = readAppService(relPath)

    assert.match(
      appService,
      /^\s+DB_POOL_IDLE_TIMEOUT:\s+\$\{DB_POOL_IDLE_TIMEOUT:-30000\}$/m,
      `${relPath} must default DB_POOL_IDLE_TIMEOUT to 30000`,
    )
    assert.match(
      appService,
      /^\s+UV_THREADPOOL_SIZE:\s+\$\{UV_THREADPOOL_SIZE:-16\}$/m,
      `${relPath} must default UV_THREADPOOL_SIZE to 16`,
    )
  })
}

for (const relPath of ['starters/docker/compose.fullapp.dev.yml', 'docker-compose.fullapp.dev.yml']) {
  test(`${relPath} leaves MCP to the dedicated mcp service`, () => {
    const content = fs.readFileSync(path.resolve(ROOT, relPath), 'utf8')
    const appStart = content.indexOf('\n  app:')
    const appEnd = content.indexOf('\n  documents-collab:', appStart)
    assert.notStrictEqual(appStart, -1, `${relPath} must define the app service`)
    assert.notStrictEqual(appEnd, -1, `${relPath} must define documents-collab after app`)
    const appService = content.slice(appStart, appEnd)

    assert.match(content, /\n  mcp:\n/, `${relPath} must keep the dedicated mcp service`)
    assert.match(appService, /mcp_shared:\/run\/mcp-shared:ro/, `${relPath} mounts the MCP key volume read-only into app`)
    assert.match(
      appService,
      /^\s+OM_DEV_WITH_MCP:\s+"0"$/m,
      `${relPath} must stop yarn dev from starting a second MCP runtime that writes into the read-only key volume`,
    )
  })
}

for (const relPath of [
  ...COMPOSE_FILES,
  'starters/docker/compose.fullapp.yml',
]) {
  test(`${relPath} forwards the same mutation mode to the app and MCP services with an approval default`, () => {
    const content = fs.readFileSync(path.resolve(ROOT, relPath), 'utf8')
    for (const serviceName of ['app', 'mcp']) {
      const service = content.split(new RegExp(`^  ${serviceName}:\\n`, 'm'))[1]?.split(/^(?:  \w[\w-]*|\w[\w-]*):/m)[0]
      assert.ok(service, `${relPath} must define the ${serviceName} service`)
      assert.match(service, /^      OM_MCP_MUTATION_MODE: \$\{OM_MCP_MUTATION_MODE:-approval\}$/m, `${relPath} must default the mode to approval on ${serviceName}`)
      assert.match(service, /^      OM_MCP_MAX_MUTATION_MODE: \$\{OM_MCP_MAX_MUTATION_MODE:-\}$/m, `${relPath} must forward OM_MCP_MAX_MUTATION_MODE on ${serviceName}`)
    }
  })
}

for (const relPath of [
  'docker-compose.fullapp.dev.yml',
  'packages/create-app/template/docker-compose.fullapp.dev.yml',
  'starters/docker/compose.fullapp.dev.yml',
]) {
  test(`${relPath} forwards the same mutation mode to the app and MCP services with a blank default`, () => {
    const content = fs.readFileSync(path.resolve(ROOT, relPath), 'utf8')
    for (const serviceName of ['app', 'mcp']) {
      const service = content.split(new RegExp(`^  ${serviceName}:\\n`, 'm'))[1]?.split(/^(?:  \w[\w-]*|\w[\w-]*):/m)[0]
      assert.ok(service, `${relPath} must define the ${serviceName} service`)
      assert.match(service, /^      OM_MCP_MUTATION_MODE: \$\{OM_MCP_MUTATION_MODE:-\}$/m, `${relPath} must forward the mode to ${serviceName}`)
      assert.match(service, /^      OM_MCP_MAX_MUTATION_MODE: \$\{OM_MCP_MAX_MUTATION_MODE:-\}$/m, `${relPath} must forward OM_MCP_MAX_MUTATION_MODE on ${serviceName}`)
    }
  })
}

const AUDIT_LOGS_ENV_VARS = [
  'AUDIT_LOGS_CORE_RETENTION_DAYS',
  'AUDIT_LOGS_NON_CORE_RETENTION_HOURS',
  'AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA',
  'AUDIT_LOGS_ROTATE_INTERVAL_MS',
  'AUDIT_LOGS_MAX_PENDING',
]

const ALL_FULLAPP_COMPOSE_FILES = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
  'starters/docker/compose.fullapp.dev.yml',
  'docker-compose.fullapp.dev.yml',
  'packages/create-app/template/docker-compose.fullapp.dev.yml',
]

const dockerAvailable = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', timeout: 10_000 }).status === 0

function renderComposeConfig(relPath, overrides = {}) {
  const result = spawnSync(
    'docker',
    [
      'compose',
      '--project-directory',
      ROOT,
      '--env-file',
      '/dev/null',
      '-f',
      path.join(ROOT, relPath),
      '--profile',
      'agents',
      'config',
      '--format',
      'json',
    ],
    {
      env: {
        PATH: process.env.PATH,
        OPENCODE_PASSWORD: randomBytes(16).toString('hex'),
        JWT_SECRET: randomBytes(16).toString('hex'),
        POSTGRES_PASSWORD: randomBytes(32).toString('hex'),
        MEILISEARCH_MASTER_KEY: randomBytes(32).toString('hex'),
        APP_URL: 'https://app.example.test',
        PLATFORM_PORTAL_BASE_URL: 'https://portal.example.test',
        ...overrides,
      },
      encoding: 'utf8',
      timeout: 15_000,
    },
  )
  assert.equal(result.status, 0, `${relPath}: docker compose config failed: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

for (const relPath of ALL_FULLAPP_COMPOSE_FILES) {
  test(`${relPath} defines x-audit-logs-environment and merges it into app and mcp`, () => {
    const content = fs.readFileSync(path.resolve(ROOT, relPath), 'utf8')
    const anchorBlock = content.match(/^x-audit-logs-environment: &audit-logs-environment\n(?:  .*\n)+/m)?.[0]
    assert.ok(anchorBlock, `${relPath} must define x-audit-logs-environment: &audit-logs-environment`)

    for (const variable of AUDIT_LOGS_ENV_VARS) {
      assert.match(
        anchorBlock,
        new RegExp(`^  ${variable}: \\$\\{${variable}:-\\}$`, 'm'),
        `${relPath} must forward ${variable} with a blank default in x-audit-logs-environment`,
      )
    }

    for (const serviceName of ['app', 'mcp']) {
      const service = content.split(new RegExp(`^  ${serviceName}:\\n`, 'm'))[1]?.split(/^(?:  \w[\w-]*|\w[\w-]*):/m)[0]
      assert.ok(service, `${relPath} must define the ${serviceName} service`)
      assert.match(
        service,
        /^\s+<<: \[[^\]]*\*audit-logs-environment[^\]]*\]$/m,
        `${relPath} must merge *audit-logs-environment into ${serviceName}`,
      )
    }
  })

  test(`${relPath} resolves identical AUDIT_LOGS_* env vars for app and mcp in rendered Compose config`, { skip: !dockerAvailable }, () => {
    const overrides = {
      AUDIT_LOGS_CORE_RETENTION_DAYS: '14',
      AUDIT_LOGS_NON_CORE_RETENTION_HOURS: '24',
      AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA: 'sales.order,catalog.product',
      AUDIT_LOGS_ROTATE_INTERVAL_MS: '120000',
      AUDIT_LOGS_MAX_PENDING: '512',
    }
    const configured = renderComposeConfig(relPath, overrides)
    const defaults = renderComposeConfig(relPath)

    for (const variable of AUDIT_LOGS_ENV_VARS) {
      assert.equal(configured.services.app.environment[variable], overrides[variable], `${relPath}: app must receive ${variable}`)
      assert.equal(configured.services.mcp.environment[variable], overrides[variable], `${relPath}: mcp must receive ${variable}`)
      assert.equal(defaults.services.app.environment[variable], '', `${relPath}: app ${variable} must default to empty string`)
      assert.equal(defaults.services.mcp.environment[variable], '', `${relPath}: mcp ${variable} must default to empty string`)
    }
  })
}

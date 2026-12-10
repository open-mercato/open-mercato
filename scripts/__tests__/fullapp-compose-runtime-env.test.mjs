import test from 'node:test'
import assert from 'node:assert/strict'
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
    }
  })
}

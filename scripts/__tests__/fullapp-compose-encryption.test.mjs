import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const productionFiles = [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]
const consumers = ['app', 'mcp', 'documents-collab']
const cleanEnv = { PATH: process.env.PATH, POSTGRES_PASSWORD: randomBytes(32).toString('hex'), MEILISEARCH_MASTER_KEY: randomBytes(32).toString('hex'), JWT_SECRET: randomBytes(32).toString('hex'), APP_URL: 'https://app.example.test', PLATFORM_PORTAL_BASE_URL: 'https://portal.example.test' }
const dockerAvailable = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', timeout: 10_000 }).status === 0
const publishedDevelopmentKey = fs.readFileSync(path.join(root, 'starters/docker/compose.fullapp.dev.yml'), 'utf8')
  .match(/TENANT_DATA_ENCRYPTION_FALLBACK_KEY:\s*\$\{TENANT_DATA_ENCRYPTION_FALLBACK_KEY:-([^}]+)\}/)?.[1]
const repositoryPublishedSecrets = ['om-ephemeral-integration-fallback-key', 'tc-customers-seed-001-derived-key',
  'installation-pepper-secret-value', 'checkout-encryption-fallback-secret']
const lowVarietySecrets = ['a'.repeat(36), 'ab'.repeat(20), '\u0105'.repeat(17)]

function render(filename, overrides = {}) {
  return spawnSync('docker', ['compose', '--project-directory', root, '--env-file', '/dev/null', '-f',
    path.join(root, filename), '--profile', 'documents-collab', 'config', '--format', 'json'], {
    env: { ...cleanEnv, ...overrides }, encoding: 'utf8', timeout: 10_000,
  })
}

function rendered(filename, overrides) {
  const result = render(filename, overrides)
  assert.equal(result.status, 0, 'Compose must render the configured stack')
  return JSON.parse(result.stdout)
}

function preflight(config) {
  const service = config.services['encryption-preflight']
  return spawnSync(process.execPath, [...service.entrypoint.slice(1), ...service.command], {
    env: { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(service.environment).filter(([, value]) => value != null)) }, encoding: 'utf8', timeout: 10_000,
  })
}

const developmentFiles = productionFiles.map(filename => filename.replace('.yml', '.dev.yml'))

for (const filename of [...productionFiles, ...developmentFiles]) {
  test(`${filename}: all encryption consumers receive the selected driver and its settings`, { skip: !dockerAvailable }, () => {
    const settings = {
      OM_KMS_DRIVER: 'open-mercato/vault', OM_KMS_DRIVER_PROBE_TIMEOUT_MS: '1200',
      VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: randomBytes(32).toString('hex'),
      VAULT_TOKEN_FILE: '/run/secrets/fixture-vault-token',
    }
    const selected = rendered(filename, settings)
    const legacy = rendered(filename)
    for (const name of consumers) {
      for (const [key, value] of Object.entries(settings)) assert.equal(selected.services[name].environment[key], value)
      assert.equal(legacy.services[name].environment.OM_KMS_DRIVER ?? null, null)
    }
  })
}

for (const filename of productionFiles) {
  test(`${filename}: app start requires successful database setup`, { skip: !dockerAvailable }, () => {
    const config = rendered(filename)
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'om-compose-start-'))
    try {
      const setup = path.join(directory, 'init-or-migrate.sh')
      fs.writeFileSync(setup, 'exit "$SETUP_STATUS"\n')
      const [shell, flags, script] = config.services.app.command
      const command = script.replaceAll('/app/docker/scripts/init-or-migrate.sh', '"$SETUP_FIXTURE"')
        .replace(/yarn start|exec sh \.\/scripts\/start-production\.sh/, 'printf "%s\\n" application-started')
      for (const setupStatus of [0, 1, 78]) {
        const run = spawnSync(shell, [flags, command], {
          encoding: 'utf8',
          env: { ...cleanEnv, SETUP_FIXTURE: setup, SETUP_STATUS: String(setupStatus) },
          timeout: 10_000,
        })
        assert.equal(run.status, setupStatus, run.stderr)
        assert.equal(run.stdout, setupStatus === 0 ? 'application-started\n' : '')
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test(`${filename}: missing or incomplete encryption configuration fails the startup preflight`, { skip: !dockerAvailable }, () => {
    for (const overrides of [{}, { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '', TENANT_DATA_ENCRYPTION_KEY: '' },
      { VAULT_ADDR: 'https://vault.example.test' }, { VAULT_TOKEN: randomBytes(32).toString('hex') },
      { TENANT_DATA_ENCRYPTION: 'false' }]) {
      const config = rendered(filename, overrides)
      const result = preflight(config)
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /supply a tenant encryption key or both VAULT_ADDR and VAULT_TOKEN/)
    }
  })

  test(`${filename}: VAULT_ADDR without VAULT_TOKEN fails the preflight even with a fallback key (D70)`, { skip: !dockerAvailable || !productionFiles.includes(filename) }, () => {
    const keys = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: randomBytes(32).toString('hex'), LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex') }
    assert.equal(preflight(rendered(filename, keys)).status, 0)
    const token = randomBytes(32).toString('hex')
    assert.equal(preflight(rendered(filename, { ...keys, VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: token })).status, 0)
    for (const policy of ['reject', 'plaintext']) {
      const result = preflight(rendered(filename, { ...keys, VAULT_ADDR: 'https://vault.example.test', OM_ENCRYPTION_UNAVAILABLE_POLICY: policy }))
      assert.equal(result.status, 1)
      assert.match(result.stderr, /VAULT_ADDR is set but VAULT_TOKEN is empty; set VAULT_TOKEN or unset VAULT_ADDR/)
      assert.ok(!result.stderr.includes(keys.TENANT_DATA_ENCRYPTION_FALLBACK_KEY))
    }
  })

  test(`${filename}: a Vault token file is a configured source without a static token`, { skip: !dockerAvailable }, () => {
    const settings = {
      VAULT_ADDR: 'https://vault.example.test',
      VAULT_TOKEN_FILE: '/run/secrets/fixture-vault-token',
      LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex'),
    }
    const config = rendered(filename, settings)
    assert.equal(preflight(config).status, 0)
    for (const name of consumers) assert.equal(config.services[name].environment.VAULT_TOKEN_FILE, settings.VAULT_TOKEN_FILE)
  })

  for (const variable of ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY']) {
    test(`${filename}: operator ${variable} reaches every consumer unchanged`, { skip: !dockerAvailable }, () => {
      const key = randomBytes(32).toString('hex')
      const pepper = randomBytes(32).toString('hex')
      const config = rendered(filename, { [variable]: key, LOOKUP_HASH_PEPPER: pepper })
      assert.equal(preflight(config).status, 0)
      const service = config.services['encryption-preflight']
      assert.equal(service.image, config.services.app.image)
      for (const name of consumers) {
        const consumer = config.services[name]
        assert.deepEqual(consumer.depends_on['encryption-preflight'], { condition: 'service_completed_successfully', required: true })
        assert.equal(consumer.environment[variable], key)
        assert.equal(consumer.environment[variable === 'TENANT_DATA_ENCRYPTION_KEY'
          ? 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' : 'TENANT_DATA_ENCRYPTION_KEY'], '')
        assert.equal(consumer.environment.LOOKUP_HASH_PEPPER, pepper)
        for (const [envName, envValue] of Object.entries(service.environment)) {
          assert.equal(consumer.environment[envName], envValue, `${name} must share ${envName} with the preflight`)
        }
      }
    })
  }

  test(`${filename}: explicitly registered drivers can supply keys independently of legacy Vault`, { skip: !dockerAvailable }, () => {
    const settings = { OM_KMS_DRIVER: 'example/test', LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex') }
    assert.equal(preflight(rendered(filename, settings)).status, 0)
    assert.notEqual(preflight(rendered(filename, { ...settings, LOOKUP_HASH_PEPPER: '' })).status, 0)
  })

  test(`${filename}: an empty driver selector fails the preflight instead of counting as unset`, { skip: !dockerAvailable }, () => {
    const keys = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: randomBytes(32).toString('hex'), LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex') }
    assert.equal(preflight(rendered(filename, keys)).status, 0)
    for (const blank of ['', '  ', "''"]) {
      const result = preflight(rendered(filename, { ...keys, OM_KMS_DRIVER: blank }))
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /OM_KMS_DRIVER is set but empty\. Remove it or name a registered driver id/)
    }
  })

  test(`${filename}: configured Vault works without injecting credentials into a derived key`, { skip: !dockerAvailable }, () => {
    const settings = { VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: randomBytes(32).toString('hex'),
      VAULT_KV_PATH: 'tenant-keys/data', VAULT_REQUEST_TIMEOUT_MS: '2500', VAULT_RECOVERY_COOLDOWN_MS: '5000', VAULT_DEK_CACHE_TTL_MS: '10000',
      LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex') }
    const config = rendered(filename, settings)
    assert.equal(preflight(config).status, 0)
    for (const name of consumers) {
      const environment = config.services[name].environment
      for (const [envName, value] of Object.entries(settings)) assert.equal(environment[envName], value)
      assert.equal(environment.TENANT_DATA_ENCRYPTION_FALLBACK_KEY, '')
      assert.equal(environment.TENANT_DATA_ENCRYPTION_KEY, '')
    }
  })

  test(`${filename}: unsafe keys fail the executed startup preflight without leaking values`, { skip: !dockerAvailable }, () => {
    assert.ok(publishedDevelopmentKey)
    for (const key of [' ', 'short-test-key', "''", publishedDevelopmentKey, ...repositoryPublishedSecrets, ...lowVarietySecrets]) {
      const config = rendered(filename, { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: key })
      const result = preflight(config)
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /Tenant encryption configuration:/)
      if (key.trim() && key !== "''") assert.ok(!result.stderr.includes(key))
      assert.equal(result.stdout, '')
    }
  })

  test(`${filename}: invalid Vault address and effective fallback precedence fail safely`, { skip: !dockerAvailable }, () => {
    const token = randomBytes(32).toString('hex')
    const invalid = rendered(filename, { VAULT_ADDR: 'not-a-vault-url', VAULT_TOKEN: token })
    assert.notEqual(preflight(invalid).status, 0)
    const precedence = rendered(filename, { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'short',
      TENANT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex') })
    assert.notEqual(preflight(precedence).status, 0)
    const normalized = rendered(filename, { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: ` '${randomBytes(32).toString('hex')}' ` })
    assert.equal(preflight(normalized).status, 0)
  })

  test(`${filename}: Vault-only deployments require a strong dedicated lookup pepper`, { skip: !dockerAvailable }, () => {
    const vault = { VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: randomBytes(32).toString('hex') }
    for (const pepper of ['', ' ', "''", 'weak-lookup-pepper', publishedDevelopmentKey]) {
      const result = preflight(rendered(filename, { ...vault, LOOKUP_HASH_PEPPER: pepper }))
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /lookup/)
      if (pepper && pepper.trim() && pepper !== "''") assert.ok(!result.stderr.includes(pepper))
    }
    assert.equal(preflight(rendered(filename, {
      ...vault, LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex'),
    })).status, 0)
  })

  test(`${filename}: weak explicit peppers cannot override strong encryption keys`, { skip: !dockerAvailable }, () => {
    const key = randomBytes(32).toString('hex')
    for (const pepper of ['weak-lookup-pepper', publishedDevelopmentKey, ...repositoryPublishedSecrets, ...lowVarietySecrets]) {
      const result = preflight(rendered(filename, { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: key, LOOKUP_HASH_PEPPER: pepper }))
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /lookup/)
      assert.ok(!result.stderr.includes(pepper))
    }
  })

  test(`${filename}: dedicated lookup pepper opt-in validates explicit separation`, { skip: !dockerAvailable }, () => {
    const fallback = randomBytes(32).toString('hex')
    const legacy = randomBytes(32).toString('hex')
    const pepper = randomBytes(32).toString('hex')
    const keys = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallback, TENANT_DATA_ENCRYPTION_KEY: legacy }
    const flag = 'OM_ENCRYPTION_REQUIRE_DEDICATED_LOOKUP_PEPPER'

    assert.equal(preflight(rendered(filename, keys)).status, 0)
    assert.equal(preflight(rendered(filename, { ...keys, [flag]: 'false', LOOKUP_HASH_PEPPER: fallback })).status, 0)
    assert.equal(preflight(rendered(filename, { ...keys, [flag]: 'true', LOOKUP_HASH_PEPPER: pepper })).status, 0)
    assert.equal(preflight(rendered(filename, {
      OM_KMS_DRIVER: 'example/test', [flag]: 'true', LOOKUP_HASH_PEPPER: pepper,
    })).status, 0)

    const failures = [
      [{}, /requires a high-entropy LOOKUP_HASH_PEPPER/],
      [{ LOOKUP_HASH_PEPPER: " '' " }, /requires a high-entropy LOOKUP_HASH_PEPPER/],
      [{ LOOKUP_HASH_PEPPER: 'short-synthetic-value' }, /requires a high-entropy LOOKUP_HASH_PEPPER/],
      [{ LOOKUP_HASH_PEPPER: ` '${fallback}' ` }, /must differ from both/],
      [{ LOOKUP_HASH_PEPPER: legacy, TENANT_DATA_ENCRYPTION: 'false' }, /must differ from both/],
      [{ [flag]: 'treu', LOOKUP_HASH_PEPPER: pepper }, /must be true or false/],
    ]
    for (const [overrides, message] of failures) {
      const result = preflight(rendered(filename, { ...keys, [flag]: 'true', ...overrides }))
      assert.equal(result.status, 1)
      assert.match(result.stderr, /^Tenant encryption configuration:/)
      assert.match(result.stderr, message)
      assert.equal(result.stdout, '')
      for (const value of [fallback, legacy, pepper, 'short-synthetic-value']) {
        assert.ok(!result.stderr.includes(value))
      }
    }
  })

  test(`${filename}: remote Vault requires TLS even when an encryption fallback is supplied`, { skip: !dockerAvailable }, () => {
    const settings = { VAULT_TOKEN: randomBytes(32).toString('hex'), LOOKUP_HASH_PEPPER: randomBytes(32).toString('hex') }
    for (const key of ['', randomBytes(32).toString('hex')]) {
      for (const host of ['vault.example.test', '10.0.0.1', 'localhost.example.test', '127.0.0.1.example.test']) {
        const result = preflight(rendered(filename, {
          ...settings, TENANT_DATA_ENCRYPTION_FALLBACK_KEY: key, VAULT_ADDR: `http://${host}:8200`,
        }))
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /HTTPS/)
        assert.ok(!result.stderr.includes(settings.VAULT_TOKEN))
      }
    }
    for (const address of ['https://vault.example.test', 'http://localhost:8200', 'http://127.0.0.1:8200', 'http://[::1]:8200']) {
      assert.equal(preflight(rendered(filename, { ...settings, VAULT_ADDR: address })).status, 0)
    }
  })
}

test('shipped env examples contain no tenant encryption key value', () => {
  for (const filename of ['apps/mercato/.env.example', 'packages/create-app/template/.env.example']) {
    const text = fs.readFileSync(path.join(root, filename), 'utf8')
    assert.match(text, /^TENANT_DATA_ENCRYPTION_FALLBACK_KEY=$/m)
    assert.match(text, /^TENANT_DATA_ENCRYPTION_KEY=$/m)
    assert.match(text, /^# OM_ENCRYPTION_REQUIRE_DEDICATED_LOOKUP_PEPPER=false$/m)
  }
})

test('Compose prevents a dependent application process from starting after a failed preflight', {
  skip: !dockerAvailable || !process.env.OM_COMPOSE_ENCRYPTION_TEST_IMAGE,
}, async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  for (const filename of productionFiles) {
    for (const configured of [false, true]) {
      const fixture = rendered(filename, configured
        ? { TENANT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex') } : {})
      const directory = mkdtempSync(path.join(tmpdir(), 'om-encryption-preflight-'))
      const composePath = path.join(directory, 'compose.json')
      const project = `om-encryption-test-${randomBytes(6).toString('hex')}`
      const image = process.env.OM_COMPOSE_ENCRYPTION_TEST_IMAGE
      const { networks, ...preflightConfiguration } = fixture.services['encryption-preflight']
      const preflightService = { ...preflightConfiguration, image, network_mode: 'none' }
      writeFileSync(composePath, JSON.stringify({ services: {
        'encryption-preflight': preflightService,
        app: { image, network_mode: 'none', depends_on: {
          'encryption-preflight': fixture.services.app.depends_on['encryption-preflight'],
        }, entrypoint: ['node', '-e'], command: ["console.log('application-probe-started')"] },
      } }))
      const args = ['compose', '--project-name', project, '-f', composePath]
      const compose = (command) => spawnSync('docker', [...args, ...command], {
        encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
      })
      try {
        const result = compose(['run', '--rm', '--pull', 'never', 'app'])
        assert.equal(result.error, undefined, `${filename}: docker compose run must settle within the run-level timeout`)
        if (configured) {
          assert.equal(result.status, 0, `${filename}: configured preflight must allow the dependent process`)
          assert.match(result.stdout, /application-probe-started/)
        } else {
          assert.notEqual(result.status, 0)
          assert.doesNotMatch(result.stdout, /application-probe-started/)
          const logs = compose(['logs', '--no-color', 'encryption-preflight'])
          assert.match(result.stdout + result.stderr + logs.stdout + logs.stderr, /Tenant encryption configuration:/)
        }
      } finally {
        const cleanup = compose(['down', '--volumes', '--remove-orphans'])
        assert.equal(cleanup.status, 0, 'isolated test containers must be removed')
        rmSync(directory, { recursive: true, force: true })
      }
    }
  }
})

test('every fullapp compose file passes OM_ENCRYPTION_UNAVAILABLE_POLICY to the encryption consumers', () => {
  const mapping = /^\s+OM_ENCRYPTION_UNAVAILABLE_POLICY: \$\{OM_ENCRYPTION_UNAVAILABLE_POLICY:-\}$/gm
  for (const file of productionFiles) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    const anchor = source.slice(0, source.indexOf('\nservices:'))
    assert.equal(anchor.match(mapping)?.length, 1, `${file} maps the policy in its tenant encryption anchor`)
  }
  for (const file of ['starters/docker/compose.fullapp.dev.yml', 'docker-compose.fullapp.dev.yml', 'packages/create-app/template/docker-compose.fullapp.dev.yml']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    const keyLists = source.match(/^\s+TENANT_DATA_ENCRYPTION_KEY: \$\{TENANT_DATA_ENCRYPTION_KEY:-\}$/gm)?.length ?? 0
    assert.ok(keyLists > 0, `${file} lists tenant encryption settings`)
    assert.equal(source.match(mapping)?.length, keyLists, `${file} passes the policy wherever it passes the tenant key`)
  }
})

for (const filename of productionFiles) {
  test(`${filename}: requires production database and search credentials and opts out of demo mode`, { skip: !dockerAvailable }, () => {
    for (const variable of ['POSTGRES_PASSWORD', 'MEILISEARCH_MASTER_KEY']) {
      const result = render(filename, { [variable]: '' })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, new RegExp(variable))
    }
    const { services } = rendered(filename)
    assert.equal(services.app.environment.DEMO_MODE, 'false')
    assert.equal(services.meilisearch.environment.MEILI_ENV, 'production')
    assert.equal(services.app.environment.MEILISEARCH_API_KEY, cleanEnv.MEILISEARCH_MASTER_KEY)
  })
}

for (const filename of developmentFiles) {
  test(`${filename}: renders with the required portal URL (no .env / JWT_SECRET required) and wires app <-> mcp`, { skip: !dockerAvailable }, () => {
    const result = spawnSync('docker', ['compose', '--project-directory', root, '--env-file', '/dev/null', '-f',
      path.join(root, filename), 'config', '--format', 'json'], {
      env: { PATH: process.env.PATH, PLATFORM_PORTAL_BASE_URL: 'http://localhost:3000' }, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(result.status, 0, `${filename} must render with its required portal URL: ${result.stderr}`)
    const { services } = JSON.parse(result.stdout)
    assert.equal(services.mcp.environment.JWT_SECRET, services.app.environment.JWT_SECRET)
    assert.equal(services.mcp.image, services.app.image)
    assert.equal(services.mcp.build, undefined, `${filename}: mcp should reuse app image without duplicating build`)
    assert.equal(services.app.environment.MCP_URL, 'http://mcp:3001')
    assert.equal(services.app.environment.MCP_SERVER_API_KEY_FILE, '/run/mcp-shared/mcp-api-key')
    assert.equal(services.app.environment.OM_DEV_WITH_MCP, '0')
    assert.ok(
      (services.app.volumes ?? []).some((v) => v.source === 'mcp_shared' && v.target === '/run/mcp-shared' && v.read_only === true),
      `${filename}: app must mount mcp_shared read-only`,
    )
  })
}

for (const filename of productionFiles) {
  test(`${filename}: mcp shares app image and app wires MCP_URL, key file, and read-only mcp_shared volume`, { skip: !dockerAvailable }, () => {
    const { services } = rendered(filename)
    assert.equal(services.mcp.image, services.app.image)
    assert.equal(services.mcp.build, undefined, `${filename}: mcp should reuse app image without duplicating build`)
    assert.equal(services.app.environment.MCP_URL, 'http://mcp:3001')
    assert.equal(services.app.environment.MCP_SERVER_API_KEY_FILE, '/run/mcp-shared/mcp-api-key')
    assert.ok(
      (services.app.volumes ?? []).some((v) => v.source === 'mcp_shared' && v.target === '/run/mcp-shared' && v.read_only === true),
      `${filename}: app must mount mcp_shared read-only`,
    )
  })
}

test('standalone template mcp-entrypoint.sh works when app lives at /app without /app/apps/mercato', () => {
  const script = fs.readFileSync(path.join(root, 'packages/create-app/template/docker/scripts/mcp-entrypoint.sh'), 'utf8')
  assert.match(script, /if \[ -d \/app\/apps\/mercato \]; then\n\s+cd \/app\/apps\/mercato \|\| \{ sleep 60; continue; \}\n\s+else\n\s+cd \/app \|\| \{ sleep 60; continue; \}\n\s+fi/)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

test('native PostgreSQL has only loopback Docker bindings, accepts authenticated queries and is removed on stop', {
  skip: process.env.OM_PG_INTEGRATION !== '1',
  timeout: 120_000,
}, async () => {
  const { LoopbackPostgresContainer } = await import('../../packages/cli/dist/lib/testing/loopback-postgres-container.js')
  const { ephemeralPostgresInitSql, resolveEphemeralPostgresImage } = await import('../../packages/cli/dist/lib/testing/integration.js')
  const { Client } = await import('pg')
  const password = randomBytes(24).toString('hex')
  const container = await new LoopbackPostgresContainer(resolveEphemeralPostgresImage())
    .withEnvironment({ POSTGRES_DB: 'loopback_fixture', POSTGRES_USER: 'loopback_fixture', POSTGRES_PASSWORD: password })
    .withCopyContentToContainer([{
      content: ephemeralPostgresInitSql(),
      target: '/docker-entrypoint-initdb.d/00-open-mercato-extensions.sql',
    }])
    .withExposedPorts(5432)
    .start()
  try {
    const inspection = spawnSync('docker', ['inspect', container.getId(), '--format', '{{json .NetworkSettings.Ports}}'], {
      encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(inspection.status, 0, inspection.stderr)
    const bindings = JSON.parse(inspection.stdout)['5432/tcp']
    assert.ok(Array.isArray(bindings) && bindings.length > 0)
    for (const binding of bindings) {
      assert.equal(binding.HostIp, '127.0.0.1')
      assert.equal(Number(binding.HostPort), container.getMappedPort(5432))
    }
    const client = new Client({
      host: container.getHost(), port: container.getMappedPort(5432),
      database: 'loopback_fixture', user: 'loopback_fixture', password, connectionTimeoutMillis: 10_000,
    })
    try {
      await client.connect()
      assert.equal((await client.query('SELECT current_database() AS database')).rows[0].database, 'loopback_fixture')
      const extensions = (await client.query('SELECT extname FROM pg_extension')).rows.map((row) => row.extname)
      assert.ok(extensions.includes('vector'))
      assert.ok(extensions.includes('pgcrypto'))
    } finally {
      await client.end()
    }
  } finally {
    await container.stop()
  }
  const stopped = spawnSync('docker', ['inspect', container.getId()], { encoding: 'utf8', timeout: 10_000 })
  assert.notEqual(stopped.status, 0)
  assert.match(stopped.stderr, /no such (object|container)/i)
})

for (const loopbackHost of ['127.0.0.1', '[::1]']) {
  test(`native ${loopbackHost} app preserves cold/warm authenticated readiness, filtered execution and teardown`, {
    skip: process.env.OM_NATIVE_EPHEMERAL_INTEGRATION !== '1',
    timeout: 1_200_000,
  }, async () => {
    const {
      startEphemeralEnvironment,
      runIntegrationTestsInEphemeralEnvironment,
      readEphemeralEnvironmentState,
    } = await import('../../packages/cli/dist/lib/testing/integration.js')
    assert.equal(await readEphemeralEnvironmentState(), null, 'Use an isolated worktree without an active ephemeral environment')
    const options = {
      verbose: false, captureScreenshots: false, logPrefix: 'loopback-regression', loopbackHost,
      environmentOverrides: { JWT_SECRET: randomBytes(48).toString('hex') },
    }
    const environment = await startEphemeralEnvironment({ ...options, reuseExisting: false })
    const databasePort = new URL(environment.databaseUrl).port
    const listing = spawnSync('docker', ['ps', '--filter', `publish=${databasePort}`, '--format', '{{.ID}}'], {
      encoding: 'utf8', timeout: 10_000,
    })
    try {
      assert.equal(listing.status, 0, listing.stderr)
      const containerIds = listing.stdout.trim().split('\n').filter(Boolean)
      assert.equal(containerIds.length, 1)
      const inspection = spawnSync('docker', ['inspect', containerIds[0], '--format', '{{json .NetworkSettings.Ports}}'], {
        encoding: 'utf8', timeout: 10_000,
      })
      assert.equal(inspection.status, 0, inspection.stderr)
      const bindings = JSON.parse(inspection.stdout)['5432/tcp']
      assert.ok(Array.isArray(bindings) && bindings.length > 0)
      for (const binding of bindings) {
        assert.equal(binding.HostIp, '127.0.0.1')
        assert.equal(binding.HostPort, databasePort)
      }
      assert.equal(new URL(environment.baseUrl).hostname, loopbackHost)
      assert.equal(environment.ownedByCurrentProcess, true)
      const reused = await startEphemeralEnvironment(options)
      assert.equal(reused.ownedByCurrentProcess, false)
      assert.equal(reused.baseUrl, environment.baseUrl)
      assert.ok(reused.databaseUrl === environment.databaseUrl)
      await runIntegrationTestsInEphemeralEnvironment(['TC-AUTH-001', '--no-screenshots'])
      const stateAfterSuite = await readEphemeralEnvironmentState()
      assert.equal(stateAfterSuite?.baseUrl, environment.baseUrl)
      assert.ok(stateAfterSuite?.databaseUrl === environment.databaseUrl)
    } finally {
      await environment.stop()
    }
    assert.equal(await readEphemeralEnvironmentState(), null)
    const remaining = spawnSync('docker', ['ps', '--filter', `publish=${databasePort}`, '--format', '{{.ID}}'], {
      encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(remaining.status, 0, remaining.stderr)
    assert.equal(remaining.stdout.trim(), '')
    await assert.rejects(fetch(environment.baseUrl, { signal: AbortSignal.timeout(5_000) }))
  })
}

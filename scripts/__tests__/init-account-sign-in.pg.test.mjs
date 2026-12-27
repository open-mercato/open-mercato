import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const appRoot = path.join(repoRoot, 'apps/mercato')
const cliBin = path.join(repoRoot, 'packages/cli/bin/mercato')
const signInFixture = fileURLToPath(new URL('./fixtures/init-staff-sign-in.mjs', import.meta.url))
const domain = 'bootstrap-fixture.test'
const ownerEmail = `owner@${domain}`
const derived = { admin: `admin@${domain}`, employee: `employee@${domain}` }
const overrides = { admin: 'ops@companion-fixture.test', employee: 'staff@companion-fixture.test' }

// Run from a clean worktree after yarn build:packages, NODE_ENV=production yarn generate,
// and yarn build:packages:
// OM_PG_INTEGRATION=1 node --test scripts/__tests__/init-account-sign-in.pg.test.mjs
const options = { skip: process.env.OM_PG_INTEGRATION !== '1' }

function runNode(args, env, secrets, input) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot, env, input, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
  })
  if (result.status !== 0) {
    const diagnostic = [result.error?.code, result.signal, result.status, result.stderr]
      .filter((entry) => entry != null).join('\n')
    const sanitized = secrets.reduce((output, secret) => output.replaceAll(secret, '[redacted]'), diagnostic)
    assert.fail(`${path.basename(args[0])} failed\n${sanitized}`)
  }
  return result.stdout
}

async function checkInit({ primary = ownerEmail, companions, noDemo = false, onboarding = false, overrideEmails = false, unlistedCompanion }) {
  for (const directory of [repoRoot, appRoot]) {
    assert.equal(existsSync(path.join(directory, '.env')), false, 'Run this test in a clean worktree without a local .env')
  }

  const { LoopbackPostgresContainer } = await import('../../packages/cli/dist/lib/testing/loopback-postgres-container.js')
  const { ephemeralPostgresInitSql, resolveEphemeralPostgresImage } = await import('../../packages/cli/dist/lib/testing/integration.js')
  const { Client } = await import('pg')
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'om-init-sign-in-'))
  const database = 'init_sign_in'
  const databasePassword = randomBytes(24).toString('hex')
  const passwords = {
    superadmin: `Aa1!${randomBytes(20).toString('hex')}`,
    admin: `Aa1!${randomBytes(20).toString('hex')}`,
    employee: `Aa1!${randomBytes(20).toString('hex')}`,
  }
  const jwtSecret = randomBytes(32).toString('hex')
  const formsKey = randomBytes(32).toString('hex')
  const secrets = [databasePassword, jwtSecret, formsKey, ...Object.values(passwords)]
  let container
  try {
    container = await new LoopbackPostgresContainer(resolveEphemeralPostgresImage({}))
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: database, POSTGRES_PASSWORD: databasePassword })
      .withCopyContentToContainer([{
        content: ephemeralPostgresInitSql(),
        target: '/docker-entrypoint-initdb.d/00-open-mercato-extensions.sql',
      }])
      .withExposedPorts(5432)
      .start()
    const port = container.getMappedPort(5432)
    const databaseUrl = `postgresql://${database}:${databasePassword}@127.0.0.1:${port}/${database}`
    const env = {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      DATABASE_URL: databaseUrl,
      JWT_SECRET: jwtSecret,
      FORMS_ENCRYPTION_MASTER_KEY: formsKey,
      TENANT_DATA_ENCRYPTION: 'off',
      CACHE_STRATEGY: 'memory',
      QUEUE_BASE_DIR: path.join(scratch, 'queue'),
      ATTACHMENTS_PARTITION_PRIVATE_ATTACHMENTS_ROOT: path.join(scratch, 'attachments'),
      OM_DISABLE_EMAIL_DELIVERY: '1',
      OM_SEARCH_ENABLED: 'false',
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
      DEMO_MODE: 'false',
      SELF_SERVICE_ONBOARDING_ENABLED: onboarding ? 'true' : 'false',
      OM_INIT_SUMMARY_COLUMNS: '120',
      NO_COLOR: '1',
    }
    const initOutput = runNode([
      cliBin, 'init', '--no-examples', '--org=Init Sign-In Fixture', `--email=${primary}`,
      ...(noDemo ? ['--no-demo-users'] : []),
    ], {
      ...env,
      OM_INIT_SUPERADMIN_PASSWORD: passwords.superadmin,
      OM_INIT_ADMIN_PASSWORD: passwords.admin,
      OM_INIT_EMPLOYEE_PASSWORD: passwords.employee,
      ...(overrideEmails ? { OM_INIT_ADMIN_EMAIL: overrides.admin, OM_INIT_EMPLOYEE_EMAIL: overrides.employee } : {}),
    }, secrets)

    const listedAccounts = [
      ['superadmin', primary],
      ...Object.entries(companions).filter(([, email]) => email !== primary.toLowerCase()),
    ]
    const [, summary] = initOutput.split('DEVELOPMENT ACCOUNTS')
    assert.ok(summary !== undefined, 'Init must print the account summary')
    assert.deepEqual(Array.from(summary.matchAll(/^\s*Email:\s+(\S+)/gm), (match) => match[1]),
      listedAccounts.map(([, email]) => email))

    const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000, query_timeout: 10_000 })
    let users
    try {
      await client.connect()
      const { rows } = await client.query(
        'SELECT id, lower(email) AS email, is_confirmed, password_hash IS NOT NULL AS has_password FROM users',
      )
      users = rows
    } finally {
      await client.end()
    }
    const expectedEmails = listedAccounts.map(([, email]) => email.toLowerCase())
    if (unlistedCompanion) expectedEmails.push(unlistedCompanion)
    assert.deepEqual(users.map(({ email }) => email).sort(), expectedEmails.sort())
    for (const user of users) {
      const active = !onboarding || user.email === primary.toLowerCase()
      assert.equal(user.is_confirmed, active, `Confirmation state for ${user.email}`)
      assert.equal(user.has_password, active, `Password availability for ${user.email}`)
    }

    const accounts = listedAccounts
      .filter(([role]) => !onboarding || role === 'superadmin')
      .map(([role, email]) => ({
        role, email, password: passwords[role], id: users.find((user) => user.email === email.toLowerCase()).id,
      }))
    runNode([signInFixture, appRoot], env, secrets, JSON.stringify(accounts))
  } finally {
    try {
      await container?.stop()
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
}

test('init derives both companion emails from the primary domain and both companions can sign in', options,
  () => checkInit({ companions: derived }))

test('init honors explicit companion emails and both companions can sign in', options,
  () => checkInit({ companions: overrides, overrideEmails: true }))

test('init --no-demo-users creates and lists only the primary account, which can sign in', options,
  () => checkInit({ companions: {}, noDemo: true }))

for (const [mixedCase, role] of [['AdMiN', 'admin'], ['EmPlOyEe', 'employee']]) {
  test(`init preserves a mixed-case ${role} primary login while onboarding disables the companions`, options,
    () => checkInit({
      primary: `${mixedCase}@${domain}`,
      companions: derived,
      onboarding: true,
      unlistedCompanion: `${role}@acme.com`,
    }))
}

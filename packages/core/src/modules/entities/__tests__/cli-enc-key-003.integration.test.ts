/** @jest-environment node */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as esbuild from 'esbuild'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldValue,
  EncryptionMap,
} from '@open-mercato/core/modules/entities/data/entities'
import {
  decryptWithAesGcm,
  encryptWithAesGcm,
  legacyHashForLookup,
} from '@open-mercato/shared/lib/encryption/aes'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'

const databaseUrl = process.env.OM_ENCRYPTION_MAINTENANCE_TEST_DATABASE_URL
const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const repoRoot = path.resolve(__dirname, '../../../../../..')

const VECTOR_STOCK_FIELDS = [
  { field: 'links' },
  { field: 'payload' },
  { field: 'result_title' },
  { field: 'result_subtitle' },
  { field: 'result_icon' },
  { field: 'result_badge' },
  { field: 'result_snapshot' },
  { field: 'primary_link_href' },
  { field: 'primary_link_label' },
]

function keyedLookupHash(value: string, pepper: string): string {
  return `v2:${createHmac('sha256', pepper).update(value.toLowerCase().trim()).digest('hex')}`
}

function buildIsolatedEnv(dbUrl: string, overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'TENANT_DATA_ENCRYPTION_KEY',
    'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
    'TENANT_DATA_ENCRYPTION_OLD_KEY',
    'LOOKUP_HASH_PEPPER',
    'LOOKUP_HASH_OLD_PEPPER',
    'VAULT_ADDR',
    'VAULT_TOKEN',
    'VAULT_TOKEN_FILE',
    'OM_KMS_DRIVER',
    'OM_ROTATION_PROGRESS',
  ]) {
    delete env[key]
  }
  return {
    ...env,
    NODE_PATH: path.join(repoRoot, 'node_modules'),
    DATABASE_URL: dbUrl,
    TENANT_DATA_ENCRYPTION: 'yes',
    ALLOW_DERIVED_KMS_FALLBACK: 'true',
    FORCE_COLOR: '0',
    NODE_NO_WARNINGS: '1',
    ...overrides,
  }
}

async function runDisposableChild(
  activeChildren: Set<ChildProcess>,
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChildren.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Disposable child process timed out:\nstdout=${stdout}\nstderr=${stderr}`))
    }, 60_000)

    child.on('error', (err) => {
      clearTimeout(timer)
      activeChildren.delete(child)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      activeChildren.delete(child)
      resolve({ code, stdout, stderr })
    })
  })
}

describePostgres('TC-ENC-KEY-003 disposable child-process rotation and system backfill in PostgreSQL', () => {
  const database = `enc_key_003_${randomUUID().replaceAll('-', '')}`
  const activeChildren = new Set<ChildProcess>()
  let admin: Client
  let orm: MikroORM
  let postgres: StartedTestContainer | undefined
  let testDbUrl: string
  let workDir: string
  let cliBundlePath: string
  let verifyBundlePath: string

  beforeAll(async () => {
    let url: URL
    if (databaseUrl) {
      url = new URL(databaseUrl)
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      const password = randomBytes(24).toString('hex')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_PASSWORD: password })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      url = new URL(`postgres://postgres@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`)
      url.password = password
    }

    admin = new Client({ connectionString: url.toString() })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}"`)
    url.pathname = `/${database}`
    testDbUrl = url.toString()

    orm = await MikroORM.init({
      clientUrl: testDbUrl,
      entities: [Tenant, Organization, User, EncryptionMap, CustomEntity, CustomEntityStorage, CustomFieldDef, CustomFieldValue],
    })
    await orm.schema.create()

    workDir = await mkdtemp(path.join(tmpdir(), 'om-enc-key-003-'))
    const cliRunnerSource = path.join(workDir, 'run-cli.ts')
    const verifyRunnerSource = path.join(workDir, 'verify-user.ts')
    cliBundlePath = path.join(workDir, 'run-cli.cjs')
    verifyBundlePath = path.join(workDir, 'verify-user.cjs')

    // Child 1 / Child 3 script: boots a real MikroORM connection against the disposable Postgres DB
    // and executes the real `packages/core/src/modules/entities/cli.ts` command.
    await writeFile(
      cliRunnerSource,
      `import 'reflect-metadata'
import { registerOrmEntities, getOrm } from '@open-mercato/shared/lib/db/mikro'
import { registerDiRegistrars } from '@open-mercato/shared/lib/di/container'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerCliModules } from '@open-mercato/shared/modules/registry'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldValue,
  EncryptionMap,
} from '@open-mercato/core/modules/entities/data/entities'
import entitiesCli from '@open-mercato/core/modules/entities/cli'

const [commandName, ...rest] = process.argv.slice(2)
const systemMode = process.env.TC_SYSTEM_MAP_MODE === '1'

registerDiRegistrars([])
registerOrmEntities([Tenant, Organization, User, EncryptionMap, CustomEntity, CustomEntityStorage, CustomFieldDef, CustomFieldValue])
registerEntityIds({ auth: { user: 'auth:user' } } as any)
registerCliModules([{
  id: 'auth',
  defaultEncryptionMaps: [{
    entityId: 'auth:user',
    ...(systemMode ? { keyScope: 'system' as const } : {}),
    fields: [{ field: 'email', hashField: 'email_hash' }],
  }],
}])

async function main() {
  const command = entitiesCli.find((entry) => entry.command === commandName)
  if (!command) throw new Error(\`Unknown entities command: \${commandName}\`)
  await command.run(rest)
}

main()
  .then(async () => {
    await getOrm().then((orm) => orm.close(true)).catch(() => undefined)
    process.exit(0)
  })
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : String(err))
    await getOrm().then((orm) => orm.close(true)).catch(() => undefined)
    process.exit(1)
  })
`,
      'utf8',
    )

    // Child 2 script: completely separate fresh Node process running ONLY on the new key + pinned
    // LOOKUP_HASH_PEPPER (no TENANT_DATA_ENCRYPTION_OLD_KEY). Finds the rotated user by email_hash
    // via AuthService and verifies decrypted email matches the original plaintext.
    await writeFile(
      verifyRunnerSource,
      `import 'reflect-metadata'
import { MikroORM } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

registerEntityIds({ auth: { user: 'auth:user' } } as any)

async function main() {
  const tenantId = process.env.TC_TENANT_ID!
  const email = process.env.TC_EMAIL!
  const orm = await MikroORM.init({
    clientUrl: process.env.DATABASE_URL!,
    entities: [User, EncryptionMap],
  })
  try {
    const em = orm.em.fork()
    const encryptionService = new TenantDataEncryptionService(em, {
      kms: createKmsService(),
      isolatedKeyCache: true,
    })
    registerTenantEncryptionSubscriber(em, encryptionService)
    const auth = new AuthService(em)
    const found = await auth.findUserByEmailAndTenant(email, tenantId)
    if (!found) throw new Error('Fixture user not found by email_hash under new configuration')
    console.log('TC_VERIFY_RESULT=' + JSON.stringify({ id: found.id, email: found.email, emailHash: found.emailHash }))
  } finally {
    await orm.close(true)
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
`,
      'utf8',
    )

    const workspaceAliasPlugin: esbuild.Plugin = {
      name: 'workspace-src-alias',
      setup(build) {
        build.onResolve({ filter: /^(?:#generated\/|@open-mercato\/core\/generated\/)entities\.ids\.generated$/ }, () => ({
          path: path.join(repoRoot, 'packages/core/jest.mocks/entities.ids.generated.js'),
        }))
        build.onResolve({ filter: /^@open-mercato\/([^/]+)(?:\/(.*))?$/ }, async (args) => {
          const match = args.path.match(/^@open-mercato\/([^/]+)(?:\/(.*))?$/)
          if (!match) return null
          const pkg = match[1]!
          const sub = match[2]
          const base = sub
            ? path.join(repoRoot, 'packages', pkg, 'src', sub)
            : path.join(repoRoot, 'packages', pkg, 'src', 'index')
          const resolved = await build.resolve(base, {
            resolveDir: path.dirname(base),
            kind: args.kind,
          })
          return resolved.errors.length ? null : { path: resolved.path }
        })
        // Keep third-party node_modules external so Node loads native/ESM packages normally.
        build.onResolve({ filter: /^[^./#]/ }, (args) => {
          if (args.path.startsWith('@open-mercato/')) return null
          return { path: args.path, external: true }
        })
      },
    }

    const commonBuild: esbuild.BuildOptions = {
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      plugins: [workspaceAliasPlugin],
      tsconfigRaw: {
        compilerOptions: {
          experimentalDecorators: true,
          useDefineForClassFields: false,
        },
      },
    }

    await Promise.all([
      esbuild.build({ ...commonBuild, entryPoints: [cliRunnerSource], outfile: cliBundlePath }),
      esbuild.build({ ...commonBuild, entryPoints: [verifyRunnerSource], outfile: verifyBundlePath }),
    ])
  }, 120_000)

  afterAll(async () => {
    for (const child of activeChildren) {
      if (!child.killed) child.kill('SIGKILL')
    }
    await orm?.close(true)
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
      await admin.end()
    }
    await postgres?.stop()
    if (workDir) await rm(workDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    await orm.em.execute('TRUNCATE users, encryption_maps, organizations, tenants CASCADE')
  })

  it('TC-ENC-KEY-003: rotates a tenant with vector:vector_search map (exit 0 + reindex instruction) and verifies decryption & email_hash lookup in a fresh child', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const fixtureEmail = `tc-enc-key-003-${randomUUID().slice(0, 8)}@example.test`
    const oldRoot = randomBytes(32).toString('hex')
    const newRoot = randomBytes(32).toString('hex')

    const oldDek = (await createDerivedKeyKmsService(oldRoot).getTenantDek(tenantId))!.key
    const preRotationCiphertext = encryptWithAesGcm(fixtureEmail, oldDek).value!
    const pinnedHash = keyedLookupHash(fixtureEmail, oldRoot)

    await orm.em.execute(
      'INSERT INTO tenants (id, name, is_active, created_at, updated_at) VALUES (?, ?, true, NOW(), NOW())',
      [tenantId, 'TC-ENC-KEY-003 Fixture Tenant'],
    )
    await orm.em.execute(
      'INSERT INTO organizations (id, tenant_id, name, depth, root_id, tree_path, ancestor_ids, child_ids, descendant_ids, is_active, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, \'[]\'::jsonb, \'[]\'::jsonb, \'[]\'::jsonb, true, NOW(), NOW())',
      [organizationId, tenantId, 'Fixture Org', organizationId, organizationId],
    )
    await orm.em.execute(
      'INSERT INTO encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?::jsonb, true, NOW(), NOW()), (?, ?, ?, ?, ?::jsonb, true, NOW(), NOW())',
      [
        randomUUID(), 'vector:vector_search', tenantId, null, JSON.stringify(VECTOR_STOCK_FIELDS),
        randomUUID(), 'auth:user', tenantId, organizationId, JSON.stringify([{ field: 'email', hashField: 'email_hash' }]),
      ],
    )
    await orm.em.execute(
      'INSERT INTO users (id, tenant_id, organization_id, email, email_hash, created_at) VALUES (?, ?, ?, ?, ?, NOW())',
      [userId, tenantId, organizationId, preRotationCiphertext, pinnedHash],
    )

    // Child 1: rotate-encryption-key with new key, old key, and pinned LOOKUP_HASH_PEPPER.
    const rotateResult = await runDisposableChild(
      activeChildren,
      cliBundlePath,
      ['rotate-encryption-key', '--tenant', tenantId, '--acknowledge-unprotected-key-rotation'],
      buildIsolatedEnv(testDbUrl, {
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: newRoot,
        TENANT_DATA_ENCRYPTION_OLD_KEY: oldRoot,
        LOOKUP_HASH_PEPPER: oldRoot,
      }),
    )

    if (rotateResult.code !== 0) {
      throw new Error(`rotate-encryption-key failed (code=${rotateResult.code}):\nstdout=${rotateResult.stdout}\nstderr=${rotateResult.stderr}`)
    }
    expect(rotateResult.code).toBe(0)
    expect(rotateResult.stdout).toContain(
      `vector entries are rebuilt, not rotated: run \`mercato search reindex --tenant ${tenantId} --purgeFirst\``,
    )
    expect(rotateResult.stderr).toContain(`mercato search reindex --tenant ${tenantId} --purgeFirst`)

    // Confirm raw stored ciphertext changed and no longer opens under the old key.
    const [stored] = await orm.em.execute<Array<{ email: string; email_hash: string }>>(
      'SELECT email, email_hash FROM users WHERE id = ?',
      [userId],
    )
    expect(stored!.email).not.toBe(preRotationCiphertext)
    expect(decryptWithAesGcm(stored!.email, oldDek)).toBeNull()
    expect(stored!.email_hash).toBe(pinnedHash)

    // Child 2: fresh process on new configuration ONLY (no TENANT_DATA_ENCRYPTION_OLD_KEY).
    const verifyResult = await runDisposableChild(
      activeChildren,
      verifyBundlePath,
      [],
      buildIsolatedEnv(testDbUrl, {
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: newRoot,
        LOOKUP_HASH_PEPPER: oldRoot,
        TC_TENANT_ID: tenantId,
        TC_EMAIL: fixtureEmail,
      }),
    )

    if (verifyResult.code !== 0) {
      throw new Error(`verify child failed (code=${verifyResult.code}):\nstdout=${verifyResult.stdout}\nstderr=${verifyResult.stderr}`)
    }
    expect(verifyResult.code).toBe(0)
    const resultLine = verifyResult.stdout
      .split('\n')
      .find((line) => line.startsWith('TC_VERIFY_RESULT='))
    expect(resultLine).toBeDefined()
    const parsed = JSON.parse(resultLine!.slice('TC_VERIFY_RESULT='.length)) as { id: string; email: string; emailHash: string }
    expect(parsed).toEqual({
      id: userId,
      email: fixtureEmail,
      emailHash: pinnedHash,
    })
  }, 60_000)

  it('backfill-system-encryption child process reseals old-root rows, preserves current rows, recomputes hashes, and exits non-zero on unreadable rows', async () => {
    const oldRoot = randomBytes(32).toString('hex')
    const newRoot = randomBytes(32).toString('hex')
    const unknownRoot = randomBytes(32).toString('hex')
    const newPepper = randomBytes(32).toString('hex')

    const keyId = 'system:auth:user'
    const oldSystemDek = (await createDerivedKeyKmsService(oldRoot).getTenantDek(keyId))!.key
    const newSystemDek = (await createDerivedKeyKmsService(newRoot).getTenantDek(keyId))!.key
    const unknownSystemDek = (await createDerivedKeyKmsService(unknownRoot).getTenantDek(keyId))!.key

    const oldRowId = randomUUID()
    const currentRowId = randomUUID()
    const unreadableRowId = randomUUID()

    const oldCipher = encryptWithAesGcm('sys-old@example.test', oldSystemDek).value!
    const currentCipher = encryptWithAesGcm('sys-current@example.test', newSystemDek).value!
    const unreadableCipher = encryptWithAesGcm('sys-unreadable@example.test', unknownSystemDek).value!

    await orm.em.execute(
      'INSERT INTO users (id, tenant_id, organization_id, email, email_hash, created_at) VALUES (?, NULL, NULL, ?, ?, NOW()), (?, NULL, NULL, ?, ?, NOW()), (?, NULL, NULL, ?, ?, NOW())',
      [
        oldRowId, oldCipher, legacyHashForLookup('sys-old@example.test'),
        currentRowId, currentCipher, keyedLookupHash('sys-current@example.test', newPepper),
        unreadableRowId, unreadableCipher, 'preserve-unreadable-hash',
      ],
    )

    const backfillResult = await runDisposableChild(
      activeChildren,
      cliBundlePath,
      ['backfill-system-encryption'],
      buildIsolatedEnv(testDbUrl, {
        TC_SYSTEM_MAP_MODE: '1',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: newRoot,
        TENANT_DATA_ENCRYPTION_OLD_KEY: oldRoot,
        LOOKUP_HASH_PEPPER: newPepper,
      }),
    )

    expect(backfillResult.code).toBe(1)
    if (!backfillResult.stdout.includes('Unreadable fields: 1')) {
      throw new Error(`Unexpected backfill output:\nstdout=${backfillResult.stdout}\nstderr=${backfillResult.stderr}`)
    }
    expect(backfillResult.stdout).toContain('Unreadable fields: 1')

    const rows = await orm.em.execute<Array<{ id: string; email: string; email_hash: string }>>(
      'SELECT id, email, email_hash FROM users WHERE id IN (?, ?, ?)',
      [oldRowId, currentRowId, unreadableRowId],
    )
    const byId = new Map(rows.map((row) => [row.id, row]))

    // Old-root row resealed under newSystemDek and hash recomputed under newPepper.
    expect(decryptWithAesGcm(byId.get(oldRowId)!.email, newSystemDek)).toBe('sys-old@example.test')
    expect(decryptWithAesGcm(byId.get(oldRowId)!.email, oldSystemDek)).toBeNull()
    expect(byId.get(oldRowId)!.email_hash).toBe(keyedLookupHash('sys-old@example.test', newPepper))

    // Current-key row preserved byte-for-byte.
    expect(byId.get(currentRowId)!.email).toBe(currentCipher)

    // Unreadable row untouched.
    expect(byId.get(unreadableRowId)!.email).toBe(unreadableCipher)
    expect(byId.get(unreadableRowId)!.email_hash).toBe('preserve-unreadable-hash')
  }, 60_000)
})

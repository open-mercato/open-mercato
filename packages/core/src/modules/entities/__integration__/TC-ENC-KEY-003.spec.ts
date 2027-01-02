import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'entities', 'search'],
  requiredEnvVars: ['OM_INTEGRATION_MAINTENANCE_EXCLUSIVE'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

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
  const normalized = value.toLowerCase().trim()
  return `v2:${createHmac('sha256', pepper).update(normalized).digest('hex')}`
}

function buildIsolatedChildEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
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
  ]) {
    delete env[key]
  }
  return {
    ...env,
    TENANT_DATA_ENCRYPTION: 'yes',
    ALLOW_DERIVED_KMS_FALLBACK: 'true',
    FORCE_COLOR: '0',
    NODE_NO_WARNINGS: '1',
    ...overrides,
  }
}

async function withDatabase<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-ENC-KEY-003')
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function runTrackedChild(
  activeChildren: Set<ChildProcess>,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChildren.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Child process timed out after ${options.timeoutMs ?? 120_000}ms`))
    }, options.timeoutMs ?? 120_000)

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

test.describe('TC-ENC-KEY-003: tenant key rotation with vector:vector_search map and pinned lookup pepper', () => {
  test('rotates a fixture tenant with exit 0, prints the vector reindex step, and decrypts/finds the fixture user in a fresh child', async ({ request }) => {
    test.setTimeout(180_000)
    const activeChildren = new Set<ChildProcess>()
    let superadminToken: string | null = null
    let tenantId: string | null = null
    let fixtureUserId: string | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      const stamp = randomUUID().slice(0, 12)
      const createTenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `TC-ENC-KEY-003 ${stamp}` },
      })
      expect(createTenantResponse.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const tenantBody = await readJsonSafe<Record<string, unknown>>(createTenantResponse)
      tenantId = String(tenantBody?.id ?? tenantBody?.tenantId ?? '')
      expect(tenantId, 'fixture tenant id must be returned').toBeTruthy()

      const fixtureOldKey = randomBytes(32).toString('hex')
      const fixtureNewKey = randomBytes(32).toString('hex')
      const fixtureEmail = `tc-enc-key-003-${stamp}@example.test`
      const oldDek = (await createDerivedKeyKmsService(fixtureOldKey).getTenantDek(tenantId))!.key
      const preRotationCiphertext = encryptWithAesGcm(fixtureEmail, oldDek).value!
      const pinnedEmailHash = keyedLookupHash(fixtureEmail, fixtureOldKey)

      fixtureUserId = randomUUID()
      await withDatabase(async (client) => {
        // Ensure both vector:vector_search and auth:user encryption maps exist for the fixture tenant.
        const existing = await client.query<{ entity_id: string }>(
          `select entity_id from encryption_maps where tenant_id = $1 and deleted_at is null`,
          [tenantId],
        )
        const existingEntities = new Set(existing.rows.map((row) => row.entity_id))
        if (!existingEntities.has('vector:vector_search')) {
          await client.query(
            `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
             values ($1, 'vector:vector_search', $2, null, $3::jsonb, true, now(), now())`,
            [randomUUID(), tenantId, JSON.stringify(VECTOR_STOCK_FIELDS)],
          )
        }
        if (!existingEntities.has('auth:user')) {
          await client.query(
            `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
             values ($1, 'auth:user', $2, null, $3::jsonb, true, now(), now())`,
            [randomUUID(), tenantId, JSON.stringify([{ field: 'email', hashField: 'email_hash' }])],
          )
        }
        await client.query(
          `insert into users (id, tenant_id, organization_id, email, email_hash, created_at)
           values ($1, $2, null, $3, $4, now())`,
          [fixtureUserId, tenantId, preRotationCiphertext, pinnedEmailHash],
        )
      })

      // Child 1: rotate the fixture tenant off fixtureOldKey onto fixtureNewKey with pinned LOOKUP_HASH_PEPPER.
      const rotationRun = await runTrackedChild(
        activeChildren,
        [
          cliBin, 'entities', 'rotate-encryption-key', '--tenant', tenantId,
          '--acknowledge-unprotected-key-rotation', '--enter-maintenance', '--exit-maintenance',
        ],
        {
          cwd: runtimeAppRoot,
          env: buildIsolatedChildEnv({
            TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fixtureNewKey,
            TENANT_DATA_ENCRYPTION_OLD_KEY: fixtureOldKey,
            LOOKUP_HASH_PEPPER: fixtureOldKey,
          }),
        },
      )
      const combinedOutput = `${rotationRun.stdout}\n${rotationRun.stderr}`
      expect(rotationRun.code, `rotate-encryption-key must exit 0:\n${combinedOutput}`).toBe(0)
      expect(rotationRun.stdout).toContain(
        `vector entries are rebuilt, not rotated: run \`mercato search reindex --tenant ${tenantId} --purgeFirst\``,
      )

      // Child 2: fresh process with ONLY the new key + pinned LOOKUP_HASH_PEPPER (no OLD_KEY).
      // Verifies lookup by email_hash and decryption under the new derived key.
      const verifyScript = [
        "import { Client } from 'pg'",
        "import { decryptEntityFieldWithAesGcm, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'",
        "import { createKmsService, resolveReadDeks } from '@open-mercato/shared/lib/encryption/kms'",
        'const tenantId = process.env.TC_TENANT_ID',
        'const expectedEmail = process.env.TC_EMAIL',
        'const previousCiphertext = process.env.TC_PREV_CIPHERTEXT',
        'const candidates = lookupHashCandidates(expectedEmail)',
        'const client = new Client({ connectionString: process.env.DATABASE_URL })',
        'await client.connect()',
        'try {',
        '  const { rows } = await client.query(',
        '    "select id, email, email_hash from users where tenant_id = $1 and email_hash = any($2::text[])",',
        '    [tenantId, candidates],',
        '  )',
        '  if (rows.length !== 1) throw new Error(`Expected 1 user by email_hash, found ${rows.length}`)',
        '  const row = rows[0]',
        '  if (row.email === previousCiphertext) throw new Error("Ciphertext was not rotated")',
        '  const deks = await resolveReadDeks(createKmsService(), tenantId)',
        '  const decrypted = deks.map((dek) => decryptEntityFieldWithAesGcm(row.email, dek.key, { tenantId, entityId: "auth:user", field: "email", recordId: String(row.id) })).find((v) => v !== null) ?? null',
        '  if (decrypted !== expectedEmail) throw new Error(`Decrypted email mismatch: ${String(decrypted)}`)',
        '  console.log("TC_VERIFY_RESULT=" + JSON.stringify({ id: row.id, email: decrypted, emailHash: row.email_hash }))',
        '} finally {',
        '  await client.end()',
        '}',
      ].join('\n')

      const verifyRun = await runTrackedChild(
        activeChildren,
        ['--input-type=module', '-e', verifyScript],
        {
          cwd: repoRoot,
          env: buildIsolatedChildEnv({
            TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fixtureNewKey,
            LOOKUP_HASH_PEPPER: fixtureOldKey,
            TC_TENANT_ID: tenantId,
            TC_EMAIL: fixtureEmail,
            TC_PREV_CIPHERTEXT: preRotationCiphertext,
          }),
        },
      )
      expect(verifyRun.code, `verification child failed:\n${verifyRun.stdout}\n${verifyRun.stderr}`).toBe(0)
      const resultLine = verifyRun.stdout
        .split('\n')
        .find((line) => line.startsWith('TC_VERIFY_RESULT='))
      expect(resultLine, `verification output missing result marker:\n${verifyRun.stdout}`).toBeDefined()
      const verified = JSON.parse(resultLine!.slice('TC_VERIFY_RESULT='.length)) as { id: string; email: string; emailHash: string }
      expect(verified).toEqual({
        id: fixtureUserId,
        email: fixtureEmail,
        emailHash: pinnedEmailHash,
      })
    } finally {
      for (const child of activeChildren) {
        if (!child.killed) child.kill('SIGKILL')
      }
      if (fixtureUserId) {
        await withDatabase(async (client) => {
          await client.query('delete from users where id = $1', [fixtureUserId])
        }).catch(() => undefined)
      }
      if (tenantId) {
        await withDatabase(async (client) => {
          await client.query('delete from encryption_maps where tenant_id = $1', [tenantId])
        }).catch(() => undefined)
        if (superadminToken) {
          await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId).catch(() => undefined)
        }
      }
    }
  })
})

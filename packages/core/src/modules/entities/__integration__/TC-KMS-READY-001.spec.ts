import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'
import { expect, test } from '@playwright/test'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { createDerivedKeyReader } from '@open-mercato/shared/lib/encryption/kmsReadiness'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'entities', 'customers', 'integrations', 'api_keys'],
  requiredEnvVars: ['OM_INTEGRATION_MAINTENANCE_EXCLUSIVE', 'OM_TEST_VAULT_CONTAINER'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

async function withDatabase<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('[internal] DATABASE_URL is required for TC-KMS-READY-001')
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function runCli(
  activeChildren: Set<ChildProcess>,
  args: string[],
  envOverrides: Record<string, string | undefined>,
  timeoutMs = 120_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', NODE_NO_WARNINGS: '1' }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      cwd: runtimeAppRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChildren.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(' ')}`))
    }, timeoutMs)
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

async function ensureVaultKey(vaultAddr: string, vaultToken: string, mountPath: string, tenantId: string, key: string): Promise<void> {
  const res = await fetch(`${vaultAddr.replace(/\/+$/, '')}/v1/${mountPath.replace(/^\/+|\/+$/g, '')}/tenant_key_${tenantId}`, {
    method: 'POST',
    headers: { 'X-Vault-Token': vaultToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: { key } }),
  })
  if (!res.ok) {
    throw new Error(`Failed to seed Vault test key (${res.status})`)
  }
}

test.describe('TC-KMS-READY: entities check-kms-readiness', () => {
  const activeChildren = new Set<ChildProcess>()

  test.afterEach(() => {
    for (const child of activeChildren) {
      try { child.kill('SIGTERM') } catch {}
    }
    activeChildren.clear()
  })

  test('TC-KMS-READY-001..005: detects fallback-only rows, verifies post-rotation, and fails closed on unreachable/bad_route Vault', async () => {
    const vaultAddr = process.env.VAULT_ADDR
    const vaultToken = process.env.VAULT_TOKEN
    const mountPath = process.env.VAULT_KV_PATH || 'secret/data'
    if (!vaultAddr || !vaultToken) {
      test.skip(true, 'VAULT_ADDR and VAULT_TOKEN are required (run via scripts/test-vault-people.mjs)')
      return
    }

    const tenantId = randomUUID()
    const orgId = randomUUID()
    const fallbackSecret = `kms-ready-fallback-${randomUUID()}`
    const vaultKey = generateDek()
    const derivedKey = (await createDerivedKeyReader(fallbackSecret, { alreadyNormalized: true }).getTenantDek(tenantId))!.key
    const personId = randomUUID()
    const customFieldValueId = randomUUID()
    const credId = randomUUID()
    const apiKeyId = randomUUID()
    const mapId = randomUUID()
    const nowIso = new Date().toISOString()

    try {
      await ensureVaultKey(vaultAddr, vaultToken, mountPath, tenantId, vaultKey)

      await withDatabase(async (client) => {
        await client.query(`INSERT INTO "tenants" ("id", "name", "is_active", "created_at", "updated_at") VALUES ($1, $2, true, $3, $3)`, [
          tenantId,
          `kms-ready-${tenantId.slice(0, 8)}`,
          nowIso,
        ])
        await client.query(`INSERT INTO "organizations" ("id", "tenant_id", "name", "is_active", "created_at", "updated_at") VALUES ($1, $2, $3, true, $4, $4)`, [
          orgId,
          tenantId,
          `kms-ready-org-${orgId.slice(0, 8)}`,
          nowIso,
        ])
        await client.query(`INSERT INTO "encryption_maps" ("id", "tenant_id", "organization_id", "entity_id", "fields_json", "is_active", "created_at", "updated_at") VALUES ($1, $2, $3, $4, $5::jsonb, true, $6, $6)`, [
          mapId,
          tenantId,
          orgId,
          'customers:customer_entity',
          JSON.stringify([{ field: 'display_name' }]),
          nowIso,
        ])
        await client.query(`INSERT INTO "encryption_maps" ("id", "tenant_id", "organization_id", "entity_id", "fields_json", "is_active", "created_at", "updated_at") VALUES ($1, $2, $3, $4, $5::jsonb, true, $6, $6)`, [
          randomUUID(),
          tenantId,
          orgId,
          'integrations:integration_credentials',
          JSON.stringify([{ field: 'credentials' }]),
          nowIso,
        ])
      })

      // TC-KMS-READY-001: healthy Vault, no fallback-only values for tenant
      const clean = await runCli(activeChildren, ['entities', 'check-kms-readiness', '--tenant', tenantId], {
        OM_KMS_DRIVER: undefined,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret,
        VAULT_ADDR: vaultAddr,
        VAULT_TOKEN: vaultToken,
        VAULT_KV_PATH: mountPath,
      })
      expect(clean.code).toBe(1) // --tenant always exits non-zero as PARTIAL
      expect(clean.stdout).toContain('PARTIAL')
      expect(clean.stdout).not.toContain('fallback_only=')

      // TC-KMS-READY-002: seed fallback-only mapped value, custom field value, integration credential inner blob, API key session secret
      await withDatabase(async (client) => {
        await client.query(
          `INSERT INTO "customer_entities" ("id", "tenant_id", "organization_id", "kind", "display_name", "is_active", "created_at", "updated_at") VALUES ($1, $2, $3, 'person', $4, true, $5, $5)`,
          [personId, tenantId, orgId, encryptWithAesGcm('Fallback Person', derivedKey).raw, nowIso],
        )
        await client.query(
          `INSERT INTO "custom_field_values" ("id", "tenant_id", "organization_id", "entity_id", "record_id", "field_key", "value_text", "created_at") VALUES ($1, $2, $3, 'customers:customer_entity', $4, 'secret_note', $5, $6)`,
          [customFieldValueId, tenantId, orgId, personId, encryptWithAesGcm('Fallback CF', derivedKey).raw, nowIso],
        )
        const innerBlob = encryptWithAesGcm(JSON.stringify({ apiKey: 'sk-fallback' }), derivedKey).raw
        const outerVault = encryptWithAesGcm(JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: innerBlob }), vaultKey).raw
        await client.query(
          `INSERT INTO "integration_credentials" ("id", "tenant_id", "organization_id", "integration_id", "credentials", "created_at", "updated_at") VALUES ($1, $2, $3, 'test_provider', $4::jsonb, $5, $5)`,
          [credId, tenantId, orgId, JSON.stringify(outerVault), nowIso],
        )
        await client.query(
          `INSERT INTO "api_keys" ("id", "tenant_id", "organization_id", "name", "key_hash", "key_prefix", "session_secret_encrypted", "created_at", "updated_at") VALUES ($1, $2, $3, 'kms-ready-key', $4, $5, $6, $7, $7)`,
          [apiKeyId, tenantId, orgId, `hash-${randomUUID()}`, `om_${randomUUID().slice(0, 12)}`, encryptWithAesGcm('sess-fallback', derivedKey).raw, nowIso],
        )
      })

      const dirty = await runCli(activeChildren, ['entities', 'check-kms-readiness', '--tenant', tenantId], {
        OM_KMS_DRIVER: undefined,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret,
        VAULT_ADDR: vaultAddr,
        VAULT_TOKEN: vaultToken,
        VAULT_KV_PATH: mountPath,
      })
      expect(dirty.code).toBe(1)
      expect(dirty.stdout).toMatch(/customer_entities\.display_name.*fallback_only=1/)
      expect(dirty.stdout).toMatch(/custom_field_values\.value_text.*fallback_only=1/)
      expect(dirty.stdout).toMatch(/integration_credentials\.credentials.*fallback_only=1/)
      expect(dirty.stdout).toMatch(/api_keys\.session_secret_encrypted.*fallback_only=1/)

      // TC-KMS-READY-003: rotate with fallback secret as old key and verify no fallback_only remain
      const rotate = await runCli(
        activeChildren,
        ['entities', 'rotate-encryption-key', '--tenant', tenantId, '--acknowledge-unprotected-key-rotation'],
        {
          OM_KMS_DRIVER: undefined,
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret,
          TENANT_DATA_ENCRYPTION_OLD_KEY: fallbackSecret,
          VAULT_ADDR: vaultAddr,
          VAULT_TOKEN: vaultToken,
          VAULT_KV_PATH: mountPath,
        },
      )
      expect(rotate.code, `rotate failed:\nSTDOUT:\n${rotate.stdout}\nSTDERR:\n${rotate.stderr}`).toBe(0)

      const afterRotate = await runCli(activeChildren, ['entities', 'check-kms-readiness', '--tenant', tenantId], {
        OM_KMS_DRIVER: undefined,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret,
        VAULT_ADDR: vaultAddr,
        VAULT_TOKEN: vaultToken,
        VAULT_KV_PATH: mountPath,
      })
      expect(afterRotate.stdout).not.toMatch(/fallback_only=[1-9]/)

      // TC-KMS-READY-004: unreachable Vault
      const unreachable = await runCli(activeChildren, ['entities', 'check-kms-readiness'], {
        OM_KMS_DRIVER: undefined,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret,
        VAULT_ADDR: 'http://127.0.0.1:1',
        VAULT_TOKEN: vaultToken,
        VAULT_KV_PATH: mountPath,
        VAULT_REQUEST_TIMEOUT_MS: '200',
      })
      expect(unreachable.code).toBe(1)
      expect(unreachable.stdout).toContain('unverifiable')
      expect(unreachable.stdout).not.toMatch(/fallback_only=[1-9]/)

      // TC-KMS-READY-005: wrong VAULT_KV_PATH mount
      const badMount = await runCli(activeChildren, ['entities', 'check-kms-readiness', '--tenant', tenantId], {
        OM_KMS_DRIVER: undefined,
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: fallbackSecret,
        VAULT_ADDR: vaultAddr,
        VAULT_TOKEN: vaultToken,
        VAULT_KV_PATH: 'nonexistent-mount/data',
      })
      expect(badMount.code).toBe(1)
      expect(badMount.stdout).toContain('unverifiable')
    } finally {
      await withDatabase(async (client) => {
        await client.query(`DELETE FROM "api_keys" WHERE "tenant_id" = $1`, [tenantId]).catch(() => undefined)
        await client.query(`DELETE FROM "integration_credentials" WHERE "tenant_id" = $1`, [tenantId]).catch(() => undefined)
        await client.query(`DELETE FROM "custom_field_values" WHERE "tenant_id" = $1`, [tenantId]).catch(() => undefined)
        await client.query(`DELETE FROM "customer_entities" WHERE "tenant_id" = $1`, [tenantId]).catch(() => undefined)
        await client.query(`DELETE FROM "encryption_maps" WHERE "tenant_id" = $1`, [tenantId]).catch(() => undefined)
        await client.query(`DELETE FROM "organizations" WHERE "tenant_id" = $1`, [tenantId]).catch(() => undefined)
        await client.query(`DELETE FROM "tenants" WHERE "id" = $1`, [tenantId]).catch(() => undefined)
      }).catch(() => undefined)
    }
  })
})

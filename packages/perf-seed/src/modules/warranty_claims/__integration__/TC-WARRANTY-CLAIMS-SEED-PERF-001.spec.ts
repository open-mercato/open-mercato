import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { inspectTenantEncryptionSecret } from '@open-mercato/shared/lib/encryption/keyPolicy'

export const integrationMeta = {
  dependsOnModules: ['warranty_claims', 'sales', 'customers', 'auth', 'directory', 'entities', 'dictionaries', 'currencies'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'bin.js')
const appDir = path.join(repoRoot, 'apps', 'mercato')

const seedCli = path.join(repoRoot, 'packages', 'perf-seed', 'src', 'cli.ts')

function nodeArgs(args: string[]): string[] {
  const [suite, command, ...rest] = args
  return command === 'seed-perf' ? [seedCli, suite, ...rest] : [cliBin, ...args]
}

const ENCRYPTION_ENV = {
  TENANT_DATA_ENCRYPTION: 'yes',
  ALLOW_DERIVED_KMS_FALLBACK: 'true',
}

const { NODE_V8_COVERAGE: _ignoredCoverage, ...baseCliEnv } = process.env
const cliEnv: NodeJS.ProcessEnv = {
  ...baseCliEnv,
  ...ENCRYPTION_ENV,
  FORCE_COLOR: '0',
  NODE_NO_WARNINGS: '1',
}
const effectiveCliEnv = { ...cliEnv }
loadEnv({ path: path.join(appDir, '.env'), processEnv: effectiveCliEnv, quiet: true })
if (inspectTenantEncryptionSecret(effectiveCliEnv) !== 'ok') {
  cliEnv.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = randomBytes(32).toString('hex')
}

function runMercato(args: string[]): string {
  return execFileSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    timeout: 90_000,
    env: cliEnv,
  })
}

function runMercatoRaw(args: string[]) {
  return spawnSync(process.execPath, nodeArgs(args), {
    cwd: appDir,
    encoding: 'utf8',
    env: cliEnv,
    timeout: 30_000,
  })
}

async function seedCurrencyFixtures(tenantId: string, organizationId: string): Promise<void> {
  await withClient(async (client) => {
    for (const [code, decimalPlaces] of [['USD', 2], ['EUR', 2], ['GBP', 2], ['JPY', 0], ['KWD', 3]] as const) {
      await client.query(
        'insert into currencies (id, tenant_id, organization_id, code, name, decimal_places, is_active, is_base, created_at, updated_at) values ($1, $2, $3, $4, $4, $5, true, false, now(), now()) on conflict (organization_id, tenant_id, code) do nothing',
        [randomUUID(), tenantId, organizationId, code, decimalPlaces],
      )
    }
  })
}

function activateEncryptionMaps(tenantId: string, organizationId: string): void {
  const output = runMercato(['entities', 'seed-encryption', '--tenant', tenantId, '--org', organizationId])
  expect(output).not.toContain('TENANT_DATA_ENCRYPTION is disabled')
  expect(output).toContain('Encryption maps seeded')
  expect(output).toContain('warranty_claims:warranty_claim')
}

test.describe('warranty_claims seed-perf CLI/DB integration', () => {
  test('validates tenant scope/owners, seals ciphertext at rest, resumes idempotently, and supports --link-existing with decrypted customer PII', async ({
    request,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const { tenantId, userId } = getTokenScope(token)
    expect(tenantId).toBeTruthy()
    expect(userId).toBeTruthy()

    const suffix = randomUUID()
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tc-wc-seed-perf-'))
    const soloOutDir = path.join(directory, 'solo-output')
    const linkedOutDir = path.join(directory, 'linked-output')
    const customersOutDir = path.join(directory, 'customers-output')
    const salesOutDir = path.join(directory, 'sales-output')
    const ownersFile = path.join(directory, 'owners.json')
    const foreignTenantId = randomUUID()
    const foreignUserId = randomUUID()
    let soloOrgId: string | null = null
    let linkedOrgId: string | null = null

    try {
      soloOrgId = await createOrganizationFixture(request, token, {
        name: `WC Perf Solo ${suffix}`,
        tenantId,
      })

      await withClient(async (client) => {
        await client.query(
          'insert into tenants (id, name, created_at, updated_at) values ($1, $2, now(), now())',
          [foreignTenantId, `WC Perf Foreign ${suffix}`],
        )
        await client.query(
          'insert into users (id, tenant_id, email, created_at) values ($1, $2, $3, now())',
          [foreignUserId, foreignTenantId, `wc-perf-foreign-${suffix}@example.test`],
        )
      })

      const baseSoloArgs = [
        'warranty_claims',
        'seed-perf',
        '--tier',
        'XS',
        '--scale',
        '0.025',
        '--batch',
        '4',
        '--anchor',
        '2026-11-26',
        '--owners-file',
        ownersFile,
        '--out-dir',
        soloOutDir,
      ]

      // 1. Cross-tenant owner and org refusal
      await writeFile(ownersFile, JSON.stringify({ owners: [{ userId: foreignUserId }] }))
      const rejectedOwner = runMercatoRaw([...baseSoloArgs, '--tenant', tenantId, '--org', soloOrgId])
      expect(rejectedOwner.status).toBe(2)
      expect(rejectedOwner.stderr).toContain('Every owner must be an existing user of the selected tenant')

      const rejectedScope = runMercatoRaw([...baseSoloArgs, '--tenant', foreignTenantId, '--org', soloOrgId])
      expect(rejectedScope.status).not.toBe(0)
      expect(rejectedScope.stderr).toMatch(/organization must.*belong|Database CLI tenant binding is unavailable/i)

      // 2. Standalone seed with encryption active + ciphertext at rest + idempotent --resume
      await writeFile(ownersFile, JSON.stringify({ owners: [{ userId }] }))
      activateEncryptionMaps(tenantId, soloOrgId)
      await seedCurrencyFixtures(tenantId, soloOrgId)

      const validSoloArgs = [...baseSoloArgs, '--tenant', tenantId, '--org', soloOrgId]
      expect(runMercato(validSoloArgs)).toContain('verification passed')

      const readSoloClaims = () =>
        withClient(async (client) =>
          (
            await client.query<{
              id: string
              claim_number: string
              notes: string | null
              contact_email: string | null
            }>(
              'select id, claim_number, notes, contact_email from warranty_claims where tenant_id = $1 and organization_id = $2 order by id',
              [tenantId, soloOrgId],
            )
          ).rows,
        )

      const seededSolo = await readSoloClaims()
      expect(seededSolo.length).toBeGreaterThanOrEqual(10)
      expect(
        seededSolo.every(
          (row) =>
            row.notes !== null
            && isEncryptedPayloadShape(row.notes)
            && (row.contact_email === null || isEncryptedPayloadShape(row.contact_email)),
        ),
      ).toBe(true)

      const soloManifest = JSON.parse(await readFile(path.join(soloOutDir, 'manifest.json'), 'utf8')) as {
        suite: string
        tenantId: string
        organizationId: string
        counts: { claims: number }
      }
      expect(soloManifest).toMatchObject({
        suite: 'warranty_claims',
        tenantId,
        organizationId: soloOrgId,
        counts: { claims: seededSolo.length },
      })

      const resumeOutput = runMercato([...validSoloArgs, '--resume'])
      expect(resumeOutput).toContain('resuming at')
      expect(resumeOutput).toContain('verification passed')
      expect(await readSoloClaims()).toEqual(seededSolo)

      // 3. --link-existing against real encrypted customer_entities and sales_orders
      linkedOrgId = await createOrganizationFixture(request, token, {
        name: `WC Perf Linked ${suffix}`,
        tenantId,
      })
      activateEncryptionMaps(tenantId, linkedOrgId)
      await seedCurrencyFixtures(tenantId, linkedOrgId)

      // Fail closed when upstream sales_orders / customer_entities are empty
      const missingUpstream = runMercatoRaw([
        'warranty_claims',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        linkedOrgId,
        '--tier',
        'XS',
        '--scale',
        '0.01',
        '--anchor',
        '2026-11-26',
        '--link-existing',
        '--out-dir',
        linkedOutDir,
      ])
      expect(missingUpstream.status).toBe(2)
      expect(missingUpstream.stderr).toMatch(/expected at least 1 existing rows in sales_orders/i)

      // Seed small encrypted customers + sales datasets in linkedOrgId
      runMercato([
        'customers',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        linkedOrgId,
        '--tier',
        'XS',
        '--scale',
        '0.005',
        '--batch',
        '10',
        '--anchor',
        '2026-11-26',
        '--owners-file',
        ownersFile,
        '--out-dir',
        customersOutDir,
      ])
      runMercato([
        'sales',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        linkedOrgId,
        '--tier',
        'XS',
        '--scale',
        '0.005',
        '--batch',
        '10',
        '--anchor',
        '2026-11-26',
        '--owners-file',
        ownersFile,
        '--out-dir',
        salesOutDir,
      ])

      // sales seed-perf creates synthetic customer_entity_id UUIDs (it does not support --link-existing).
      // Bind the seeded sales_orders to the real encrypted customer_entities in linkedOrgId so
      // warranty_claims --link-existing can verify order-owner consistency and decrypt customer PII.
      const boundOrders = await withClient(async (client) => {
        const result = await client.query<{ id: string; customer_entity_id: string }>(
          `with ordered_customers as (
             select id, row_number() over (order by id) as rn
             from customer_entities
             where tenant_id = $1 and organization_id = $2 and deleted_at is null
           ),
           customer_count as (
             select count(*)::int as total from ordered_customers having count(*) > 0
           ),
           ordered_orders as (
             select id, row_number() over (order by id) as rn
             from sales_orders
             where tenant_id = $1 and organization_id = $2 and deleted_at is null
           )
           update sales_orders so
           set customer_entity_id = oc.id
           from ordered_orders oo
           cross join customer_count cc
           join ordered_customers oc on oc.rn = ((oo.rn - 1) % cc.total) + 1
           where so.id = oo.id
           returning so.id, so.customer_entity_id`,
          [tenantId, linkedOrgId],
        )
        return result.rows
      })
      expect(boundOrders.length).toBeGreaterThan(0)
      const expectedCustomerByOrderId = new Map(boundOrders.map((row) => [row.id, row.customer_entity_id]))

      await withClient(async (client) => {
        await client.query(
          `with ordered as (
             select id, row_number() over (order by id) as ordinal
             from sales_orders where tenant_id = $1 and organization_id = $2 and deleted_at is null
           ) update sales_orders orders
           set currency_code = case when ordered.ordinal % 2 = 0 then 'JPY' else 'KWD' end
           from ordered where orders.id = ordered.id`,
          [tenantId, linkedOrgId],
        )
        await client.query(
          'update sales_order_lines set unit_price_gross = 1.234 where tenant_id = $1 and organization_id = $2',
          [tenantId, linkedOrgId],
        )
      })

      const linkedOutput = runMercato([
        'warranty_claims',
        'seed-perf',
        '--tenant',
        tenantId,
        '--org',
        linkedOrgId,
        '--tier',
        'XS',
        '--scale',
        '0.01',
        '--batch',
        '4',
        '--anchor',
        '2026-11-26',
        '--owners-file',
        ownersFile,
        '--link-existing',
        '--sales-catalog',
        path.join(salesOutDir, 'catalog.json'),
        '--customers-catalog',
        path.join(customersOutDir, 'catalog.json'),
        '--out-dir',
        linkedOutDir,
      ])
      expect(linkedOutput).toContain('verification passed')
      const precisions = await withClient(async (client) => (
        await client.query<{ currency_code: string; valid_precision: boolean; has_third_decimal: boolean }>(
          `select claims.currency_code,
             bool_and(mod(lines.credit_amount, case when claims.currency_code = 'JPY' then 1 else 0.001 end) = 0) as valid_precision,
             bool_or(mod(lines.credit_amount, 0.01) <> 0) as has_third_decimal
           from warranty_claim_lines lines
           join warranty_claims claims on claims.id = lines.claim_id
           where claims.tenant_id = $1 and claims.organization_id = $2
           group by claims.currency_code`,
          [tenantId, linkedOrgId],
        )
      ).rows)
      expect(precisions.map((row) => row.currency_code).sort()).toEqual(['JPY', 'KWD'])
      expect(precisions.every((row) => row.valid_precision)).toBe(true)
      expect(precisions.find((row) => row.currency_code === 'KWD')?.has_third_decimal).toBe(true)


      // Verify linked customer_name was decrypted BEFORE snapshotting (never raw ciphertext!)
      // while contact_email is encrypted at rest and links point to real upstream IDs.
      const linkedRows = await withClient(async (client) =>
        (
          await client.query<{
            order_id: string | null
            customer_id: string | null
            customer_name: string | null
            contact_email: string | null
          }>(
            'select order_id, customer_id, customer_name, contact_email from warranty_claims where tenant_id = $1 and organization_id = $2 and claim_type <> \'vendor_recovery\' order by id',
            [tenantId, linkedOrgId],
          )
        ).rows,
      )
      expect(linkedRows.length).toBeGreaterThan(0)
      expect(
        linkedRows.every(
          (row) =>
            row.order_id !== null
            && row.customer_id !== null
            && expectedCustomerByOrderId.get(row.order_id) === row.customer_id
            && row.customer_name !== null
            && !isEncryptedPayloadShape(row.customer_name)
            && (row.contact_email === null || isEncryptedPayloadShape(row.contact_email)),
        ),
      ).toBe(true)

      const linkedManifest = JSON.parse(await readFile(path.join(linkedOutDir, 'manifest.json'), 'utf8')) as {
        linkedReferences?: Record<string, { count: number; fingerprint: string }>
      }
      expect(linkedManifest.linkedReferences?.sales_orders?.count).toBeGreaterThan(0)
      expect(linkedManifest.linkedReferences?.customer_entities?.count).toBeGreaterThan(0)
    } finally {
      try {
        if (linkedOrgId) {
          await deleteOrganizationIfExists(request, token, linkedOrgId)
        }
        if (soloOrgId) {
          await deleteOrganizationIfExists(request, token, soloOrgId)
        }
        await withClient(async (client) => {
          await client.query('delete from users where id = $1 and tenant_id = $2', [
            foreignUserId,
            foreignTenantId,
          ])
          await client.query('delete from tenants where id = $1', [foreignTenantId])
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })
})

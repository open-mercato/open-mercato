import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { Client } from 'pg'
import { createOrganizationInDb } from '@open-mercato/core/helpers/integration/dbFixtures'
import { defaultEncryptionMaps } from '@open-mercato/core/modules/payment_gateways/encryption'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { computeAutopayHash } from '../lib/hash'
import en from '../i18n/en.json' with { type: 'json' }
import pl from '../i18n/pl.json' with { type: 'json' }
import { AUTOPAY_FIXTURE_SERVICE_ID, AUTOPAY_FIXTURE_SHARED_KEY, AUTOPAY_INTEGRATION_ID } from './helpers/fixtures'

export const integrationMeta = { requiredEnvVars: ['OM_TEST_VAULT_CONTAINER'] }

test.skip(!process.env.OM_TEST_VAULT_CONTAINER, 'Run yarn test:integration:vault-autopay-return with its disposable Vault')
test.describe.configure({ mode: 'default' })

const SUCCESS_URL = 'https://shop.example.invalid/checkout/success'
const CANCEL_URL = 'https://shop.example.invalid/checkout/cancel'
const TRANSACTION_ENTITY_ID = 'payment_gateways:gateway_transaction'

type ColdTenantFixture = {
  tenantId: string
  organizationId: string
  orderId: string
  returnPath: string
}

/** Only the Playwright worker switches KMS driver selection; the web app keeps its explicit driver. */
async function createTenantKeyOutsideTheApp(tenantId: string): Promise<string> {
  const selector = process.env.OM_KMS_DRIVER
  expect(selector).toBe('open-mercato/vault')
  delete process.env.OM_KMS_DRIVER
  try {
    const dek = await createKmsService().createTenantDek(tenantId)
    if (!dek?.key) throw new Error('[internal] Vault returned no tenant key')
    return dek.key
  } finally {
    process.env.OM_KMS_DRIVER = selector!
  }
}

/**
 * Provisions the tenant, its Autopay credentials and one pending payment straight in the
 * database, sealed with a key created in Vault by this worker, so the app has never
 * cached the tenant's key when the first return arrives.
 */
async function createColdTenant(db: Client, options: { sealTransaction: boolean }): Promise<ColdTenantFixture> {
  const tenantId = randomUUID()
  await db.query(
    'INSERT INTO tenants (id, name, is_active, created_at, updated_at) VALUES ($1, $2, true, now(), now())',
    [tenantId, `Autopay Vault QA ${tenantId}`],
  )
  const organizationId = await createOrganizationInDb({ name: 'Autopay Vault QA', tenantId })
  const key = await createTenantKeyOutsideTheApp(tenantId)

  const credentials = {
    serviceId: AUTOPAY_FIXTURE_SERVICE_ID,
    sharedKey: AUTOPAY_FIXTURE_SHARED_KEY,
    hashAlgorithm: 'sha256',
    gatewayUrl: 'https://autopay.example.invalid/payment',
  }
  const envelope = { __om_encrypted_credentials_blob_v1: encryptWithAesGcm(JSON.stringify(credentials), key).value }
  await db.query(
    `INSERT INTO integration_credentials (id, integration_id, credentials, organization_id, tenant_id, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2::jsonb, $3, $4, now(), now())`,
    [AUTOPAY_INTEGRATION_ID, JSON.stringify(envelope), organizationId, tenantId],
  )

  const metadata = { returnTargets: { successUrl: SUCCESS_URL, cancelUrl: CANCEL_URL } }
  if (options.sealTransaction) {
    const map = defaultEncryptionMaps.find((entry) => entry.entityId === TRANSACTION_ENTITY_ID)!
    await db.query(
      `INSERT INTO encryption_maps (entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, true, now(), now())`,
      [map.entityId, tenantId, organizationId, JSON.stringify(map.fields)],
    )
  }
  const storedMetadata = options.sealTransaction
    ? encryptWithAesGcm(JSON.stringify(metadata), key).value
    : metadata
  const orderId = randomUUID().replace(/-/g, '')
  await db.query(
    `INSERT INTO gateway_transactions
       (id, payment_id, provider_key, provider_session_id, unified_status, amount, captured_amount, currency_code,
        gateway_metadata, organization_id, tenant_id, created_at, updated_at)
     VALUES (gen_random_uuid(), gen_random_uuid(), 'autopay', $1, 'pending', 12.5, 0, 'PLN', $2::jsonb, $3, $4, now(), now())`,
    [orderId, JSON.stringify(storedMetadata), organizationId, tenantId],
  )

  const hash = computeAutopayHash([AUTOPAY_FIXTURE_SERVICE_ID, orderId], AUTOPAY_FIXTURE_SHARED_KEY, 'sha256')
  const query = new URLSearchParams({ ServiceID: AUTOPAY_FIXTURE_SERVICE_ID, OrderID: orderId, Hash: hash })
  return { tenantId, organizationId, orderId, returnPath: `/api/gateway_autopay/return?${query.toString()}` }
}

async function deleteColdTenant(db: Client, tenantId: string): Promise<void> {
  await db.query('DELETE FROM gateway_transactions WHERE tenant_id = $1', [tenantId])
  await db.query('DELETE FROM integration_credentials WHERE tenant_id = $1', [tenantId])
  await db.query('DELETE FROM encryption_maps WHERE tenant_id = $1', [tenantId])
  await db.query('DELETE FROM organizations WHERE tenant_id = $1', [tenantId])
  await db.query('DELETE FROM tenants WHERE id = $1', [tenantId])
}

function payerReturn(request: APIRequestContext, path: string, locale: 'en' | 'pl') {
  return request.get(path, { maxRedirects: 0, headers: { 'Accept-Language': locale } })
}

async function expectOutagePage(request: APIRequestContext, path: string): Promise<void> {
  for (const [locale, copy] of [['en', en], ['pl', pl]] as const) {
    const response = await payerReturn(request, path, locale)
    expect(response.status(), `${locale} return during the key outage`).toBe(503)
    expect(response.headers()['retry-after']).toBe('30')
    expect(response.headers()['cache-control']).toContain('no-store')
    const html = await response.text()
    expect(html).toContain(copy['gateway_autopay.return.temporarilyUnavailableTitle'])
    expect(html).not.toContain(SUCCESS_URL)
  }
}

async function runOutageAndRecovery(request: APIRequestContext, options: { sealTransaction: boolean }): Promise<void> {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  let tenantId: string | null = null
  try {
    const fixture = await createColdTenant(db, options)
    tenantId = fixture.tenantId
    const readiness = async () => (await request.get('/api/healthz')).status()
    expect(await readiness()).toBe(200)

    const container = process.env.OM_TEST_VAULT_CONTAINER!
    execFileSync('docker', ['kill', '--signal=STOP', container])
    try {
      await expect.poll(readiness).toBe(503)
      await expectOutagePage(request, fixture.returnPath)
    } finally {
      execFileSync('docker', ['kill', '--signal=CONT', container])
    }

    await expect.poll(readiness).toBe(200)
    await expect
      .poll(async () => (await payerReturn(request, fixture.returnPath, 'en')).status(), { timeout: 30_000 })
      .toBe(302)
    const recovered = await payerReturn(request, fixture.returnPath, 'en')
    expect(recovered.status()).toBe(302)
    expect(recovered.headers()['location']).toBe(SUCCESS_URL)
    expect(recovered.headers()['retry-after']).toBeUndefined()
  } finally {
    try {
      if (tenantId) await deleteColdTenant(db, tenantId)
    } finally {
      await db.end()
    }
  }
}

test('a signed return for a cold tenant answers 503 while Vault is paused and redirects once it resumes', async ({ request }) => {
  await runOutageAndRecovery(request, { sealTransaction: false })
})

test('a return whose payment row is sealed with the cold tenant key answers 503 during the outage and redirects after it', async ({ request }) => {
  await runOutageAndRecovery(request, { sealTransaction: true })
})

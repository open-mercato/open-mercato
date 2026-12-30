import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { Client } from 'pg'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { createOrganizationInDb } from '@open-mercato/core/helpers/integration/dbFixtures'
import { defaultEncryptionMaps } from '@open-mercato/core/modules/auth/encryption'
import { decryptEntityFieldWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'

export const integrationMeta = { requiredEnvVars: ['OM_TEST_VAULT_CONTAINER'] }

test.skip(!process.env.OM_TEST_VAULT_CONTAINER, 'Run yarn test:integration:vault-people with its disposable Vault')
test.describe.configure({ mode: 'default' })

test('the People form, detail and CSV round-trip the Vault-encrypted email', async ({ page, request }) => {
  const email = `qa-${randomUUID()}@example.invalid`
  const token = await getAuthToken(request, 'admin')
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  let personId: string | null = null
  try {
    expect((await request.get('/api/healthz')).status()).toBe(200)
    await login(page, 'admin')
    await page.goto('/backend/customers/people/create')
    const form = page.locator('form')
    await form.getByRole('textbox').first().fill('Vault')
    await form.getByRole('textbox').nth(1).fill('Fixture')
    await page.getByPlaceholder('name@example.com').fill(email)
    await page.getByRole('button', { name: 'Create Person' }).first().click()
    await expect(page).toHaveURL(/\/backend\/customers\/people-v2\/[0-9a-f-]{36}$/i)
    personId = new URL(page.url()).pathname.split('/').pop()!
    await expect(page.getByRole('link', { name: email, exact: true }).first()).toBeVisible()
    const csv = await apiRequest(request, 'GET', `/api/customers/people?id=${personId}&format=csv`, { token })
    expect(csv.status()).toBe(200)
    expect(csv.headers()['content-type']).toContain('text/csv')
    const exported = await csv.text()
    expect(exported).toContain(email)
    expect(exported).not.toContain(':v1')
    expect(exported).not.toContain(':v2')

    const { rows } = await db.query('SELECT primary_email, tenant_id FROM customer_entities WHERE id = $1', [personId])
    expect(rows).toHaveLength(1)
    expect(rows[0].primary_email).toMatch(/:v2$/)
    // Only the Playwright worker switches selection. The web app keeps its explicit driver.
    const selector = process.env.OM_KMS_DRIVER
    expect(selector).toBe('open-mercato/vault')
    delete process.env.OM_KMS_DRIVER
    try {
      const dek = await createKmsService().getTenantDek(rows[0].tenant_id)
      if (!dek) throw new Error('Legacy Vault lookup returned no tenant key')
      expect(decryptEntityFieldWithAesGcm(rows[0].primary_email, dek.key, {
        tenantId: rows[0].tenant_id,
        entityId: 'customers:customer_entity',
        field: 'primary_email',
        recordId: personId,
      })).toBe(email)
    } finally {
      process.env.OM_KMS_DRIVER = selector!
    }
  } finally {
    await db.end()
    await deleteEntityIfExists(request, token, '/api/customers/people', personId)
  }
})

test('readiness and a fresh tenant write recover when Vault resumes', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const stamp = randomUUID()
  const tenantId = randomUUID()
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  let userId: string | null = null
  await db.connect()
  try {
    // Provision outside the app so directory setup cannot warm the new tenant's DEK.
    await db.query('INSERT INTO tenants (id, name, is_active, created_at, updated_at) VALUES ($1, $2, true, now(), now())', [tenantId, `Vault QA ${stamp}`])
    const organizationId = await createOrganizationInDb({ name: 'Vault QA', tenantId })
    const map = defaultEncryptionMaps.find((entry) => entry.entityId === 'auth:user')!
    await db.query(
      'INSERT INTO encryption_maps (entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at) VALUES ($1, $2, $3, $4, true, now(), now())',
      [map.entityId, tenantId, organizationId, JSON.stringify(map.fields)],
    )
    const data = { organizationId, email: `qa-${stamp}@example.invalid`, password: randomUUID() + 'aA1!', roles: [] }
    const create = () => apiRequest(request, 'POST', '/api/auth/users', { token, data })
    const readiness = async () => (await request.get('/api/healthz')).status()
    expect(await readiness()).toBe(200)
    const container = process.env.OM_TEST_VAULT_CONTAINER!
    execFileSync('docker', ['kill', '--signal=STOP', container])
    try {
      await expect.poll(readiness).toBe(503)
      expect((await create()).status()).toBe(500)
      const { rows } = await db.query('SELECT count(*)::int AS n FROM users WHERE tenant_id = $1', [tenantId])
      expect(rows[0].n).toBe(0)
    } finally {
      execFileSync('docker', ['kill', '--signal=CONT', container])
    }
    await expect.poll(readiness).toBe(200)
    const recovered = await create()
    expect(recovered.status()).toBe(201)
    userId = (await recovered.json()).id
  } finally {
    try {
      await deleteUserIfExists(request, token, userId)
      await db.query('DELETE FROM encryption_maps WHERE tenant_id = $1', [tenantId])
      // Users may be soft-deleted by the API. Delete the scoped fixture rows before the tenant.
      await db.query('DELETE FROM users WHERE tenant_id = $1', [tenantId])
      await db.query('DELETE FROM organizations WHERE tenant_id = $1', [tenantId])
      await db.query('DELETE FROM tenants WHERE id = $1', [tenantId])
    } finally {
      await db.end()
    }
  }
})

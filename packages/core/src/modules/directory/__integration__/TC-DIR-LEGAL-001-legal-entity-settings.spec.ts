import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

const LEGAL_ENTITY_PATH = '/api/directory/legal-entity'

/**
 * TC-DIR-LEGAL-001: GET/PUT /api/directory/legal-entity roundtrip, source discrimination,
 * ACL denial (403), stale optimistic-lock 409, and Settings -> Legal entity UI flow.
 */
test.describe('TC-DIR-LEGAL-001: Directory legal entity API and Settings UI', () => {
  test('supports roundtrip save, source discrimination, ACL 403, stale-lock 409, and Settings UI', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const password = 'StrongSecret123!'
    const managerEmail = `qa-dir-legal-mgr-${stamp}@example.test`
    const deniedEmail = `qa-dir-legal-denied-${stamp}@example.test`

    let tenantId: string | null = null
    let orgId: string | null = null
    let managerUserId: string | null = null
    let deniedUserId: string | null = null

    try {
      // 1. Provision isolated tenant + org + authorized manager + unauthorized user.
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA Dir Legal ${stamp}` },
      })
      expect(tenantRes.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'tenant id')

      const orgRes = await apiRequest(request, 'POST', '/api/directory/organizations', {
        token: superadminToken,
        headers: {
          Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
        },
        data: { name: `QA Dir Legal Org ${stamp}`, tenantId },
      })
      expect(orgRes.status()).toBe(201)
      orgId = expectId((await readJsonSafe<{ id?: string }>(orgRes))?.id, 'org id')

      const mgrRes = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superadminToken,
        data: { email: managerEmail, password, organizationId: orgId, name: 'Legal Manager' },
      })
      expect(mgrRes.status()).toBe(201)
      managerUserId = expectId((await readJsonSafe<{ id?: string }>(mgrRes))?.id, 'manager user id')

      const deniedRes = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superadminToken,
        data: { email: deniedEmail, password, organizationId: orgId, name: 'No Legal ACL' },
      })
      expect(deniedRes.status()).toBe(201)
      deniedUserId = expectId((await readJsonSafe<{ id?: string }>(deniedRes))?.id, 'denied user id')

      await withClient(async (client) => {
        await client.query(
          `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
           values (gen_random_uuid(), $1, $2, $3::jsonb, null, false, now())`,
          [managerUserId, tenantId, JSON.stringify(['directory.legal_entity.manage'])],
        )
        await client.query(
          `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
           values (gen_random_uuid(), $1, $2, '[]'::jsonb, null, false, now())`,
          [deniedUserId, tenantId],
        )
      })

      const managerToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, managerEmail, password))
      const deniedToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, deniedEmail, password))

      // 2. ACL denial: user without directory.legal_entity.manage gets 403 on GET & PUT.
      const deniedGet = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, { token: deniedToken })
      expect(deniedGet.status(), 'GET without directory.legal_entity.manage must return 403').toBe(403)
      const deniedPut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: deniedToken,
        data: { name: 'Blocked Corp' },
      })
      expect(deniedPut.status(), 'PUT without directory.legal_entity.manage must return 403').toBe(403)

      // 3. Initial GET -> source: 'none', identity: null.
      const initialGet = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, { token: managerToken })
      expect(initialGet.status()).toBe(200)
      const initialBody = await readJsonSafe<{
        identity?: unknown
        source?: string
        scope?: string
        updatedAt?: string | null
        canManageInstance?: boolean
      }>(initialGet)
      expect(initialBody?.source).toBe('none')
      expect(initialBody?.identity).toBeNull()
      expect(initialBody?.canManageInstance).toBe(false)

      // 4. Tenant actor attempting instance scope gets 403.
      const forbiddenInstancePut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        data: { scope: 'instance', name: 'Sneaky Instance Override' },
      })
      expect(forbiddenInstancePut.status(), 'non-superadmin cannot write instance scope').toBe(403)

      // 5. PUT tenant legal entity -> returns source: 'tenant' and updatedAt.
      const save1 = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        data: {
          name: `Acme Controller ${stamp} Ltd.`,
          email: `privacy-${stamp}@acme.example`,
          address: '100 Market St, Example City',
          registration: `KRS ${stamp}`,
        },
      })
      expect(save1.status()).toBe(200)
      const save1Body = await readJsonSafe<{
        identity?: { name?: string; email?: string }
        source?: string
        updatedAt?: string | null
      }>(save1)
      expect(save1Body?.source).toBe('tenant')
      expect(save1Body?.identity?.name).toBe(`Acme Controller ${stamp} Ltd.`)
      const firstUpdatedAt = save1Body?.updatedAt
      expect(firstUpdatedAt).toBeTruthy()

      // 6. Second save advances updatedAt; replaying firstUpdatedAt triggers 409 conflict.
      const save2 = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: { 'x-om-ext-optimistic-lock-expected-updated-at': firstUpdatedAt! },
        data: {
          name: `Acme Controller ${stamp} v2 Ltd.`,
          email: `privacy-${stamp}@acme.example`,
        },
      })
      expect(save2.status()).toBe(200)

      const staleSave = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: { 'x-om-ext-optimistic-lock-expected-updated-at': firstUpdatedAt! },
        data: {
          name: 'Stale Overwrite Attempt',
        },
      })
      expect(staleSave.status(), 'stale optimistic lock header must return 409').toBe(409)

      // 7. Settings -> Legal entity UI save roundtrip.
      await acknowledgeGlobalNotices(page)
      await setAuthSessionCookies(page, managerToken)
      await page.goto('/backend/config/legal-entity')
      await expect(page.getByRole('heading', { name: 'Legal entity' })).toBeVisible()
      await expect(page.locator('#legal-entity-name')).toHaveValue(`Acme Controller ${stamp} v2 Ltd.`)

      const uiUpdatedName = `Acme UI Saved ${stamp} GmbH`
      await page.locator('#legal-entity-name').fill(uiUpdatedName)
      await page.getByRole('button', { name: 'Save legal entity' }).click()
      await expect(page.getByText('Legal entity identity saved.')).toBeVisible()

      await page.reload()
      await expect(page.locator('#legal-entity-name')).toHaveValue(uiUpdatedName)
    } finally {
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from module_configs where tenant_id = $1', [tenantId])
        }).catch(() => undefined)
      }
      if (managerUserId) await deleteUserAclInDb(managerUserId).catch(() => undefined)
      if (deniedUserId) await deleteUserAclInDb(deniedUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, managerUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, deniedUserId).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/organizations', orgId).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId).catch(() => undefined)
    }
  })
})

import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'customers', 'dashboards', 'directory', 'entities'] }

const ENCRYPTION_API = '/api/entities/encryption'
const CUSTOMER_ENTITY_ID = 'customers:customer_entity'
const DASHBOARD_LAYOUT_ENTITY_ID = 'dashboards:dashboard_layout'

type EncryptionMapResponse = {
  entityId?: string
  fields?: Array<{ field: string; hashField?: string | null }>
  isActive?: boolean
}

type Cleanup = {
  adminToken: string | null
  organizationId: string | null
  roleId: string | null
  userId: string | null
}

async function seedOrgEncryptionMap(input: {
  entityId: string
  tenantId: string
  organizationId: string
  fields: Array<{ field: string; hashField: string | null }>
}): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values ($1, $2, $3, $4, $5::jsonb, true, now(), now())`,
      [randomUUID(), input.entityId, input.tenantId, input.organizationId, JSON.stringify(input.fields)],
    )
  })
}

async function selectEntity(page: Page, entityId: string, options?: { waitForMapResponse?: boolean }): Promise<void> {
  const entityPicker = page.getByRole('combobox').first()
  await expect(entityPicker).toBeEnabled({ timeout: 15_000 })
  await entityPicker.click()
  const option = page.getByRole('option', { name: entityId, exact: true })
  if (options?.waitForMapResponse) {
    const mapResponse = page.waitForResponse(
      (response) => response.request().method() === 'GET'
        && new URL(response.url()).pathname === ENCRYPTION_API
        && new URL(response.url()).searchParams.get('entityId') === entityId,
    )
    await option.click()
    expect((await mapResponse).status()).toBe(200)
  } else {
    await option.click()
  }
  await expect(entityPicker).toContainText(entityId)
}

async function readOrgMap(
  request: APIRequestContext,
  token: string,
  entityId: string,
): Promise<EncryptionMapResponse> {
  const response = await apiRequest(request, 'GET', `${ENCRYPTION_API}?entityId=${encodeURIComponent(entityId)}`, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<EncryptionMapResponse>(response)) ?? {}
}

/**
 * TC-ENTITIES-015 — Settings -> Encryption "Add field" picker must offer a system entity's
 * own columns (not only fields already in the map) without logging the browser-side
 * "No fields found for entity" warning.
 *
 * Uses a throwaway organization and org-scoped admin user so shared organizations'
 * encryption maps are never touched.
 */
test.describe('TC-ENTITIES-015: encryption settings Add field picker offers entity columns', () => {
  test('org-scoped admin can add and save primary_phone on customers:customer_entity and sees dashboard_layout columns', async ({
    page,
    request,
  }) => {
    test.slow()
    const cleanup: Cleanup = { adminToken: null, organizationId: null, roleId: null, userId: null }
    const consoleWarnings: string[] = []
    page.on('console', (message) => {
      const text = message.text()
      if (text.includes('No fields found for entity')) {
        consoleWarnings.push(text)
      }
    })

    try {
      const adminToken = await getAuthToken(request, 'admin')
      cleanup.adminToken = adminToken
      const { tenantId } = getTokenContext(adminToken)

      const organizationId = await createOrganizationInDb({
        name: `TC-ENTITIES-015 ${randomUUID()}`,
        tenantId,
      })
      cleanup.organizationId = organizationId

      await seedOrgEncryptionMap({
        entityId: CUSTOMER_ENTITY_ID,
        tenantId,
        organizationId,
        fields: [{ field: 'display_name', hashField: null }],
      })

      const stamp = randomUUID()
      const email = `tc-entities-015-${stamp}@example.com`
      const password = `Aa1!${randomBytes(16).toString('hex')}`
      const roleId = await createRoleFixture(request, adminToken, { name: `TC-ENTITIES-015 ${stamp}` })
      cleanup.roleId = roleId
      const userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })
      cleanup.userId = userId

      await setUserAclInDb({
        userId,
        tenantId,
        features: ['entities.*'],
        organizations: [organizationId],
      })

      const scopedToken = await getAuthToken(request, email, password)
      expect(getTokenContext(scopedToken).organizationId).toBe(organizationId)
      const initialMap = await readOrgMap(request, scopedToken, CUSTOMER_ENTITY_ID)
      // Mandatory module-declared fields are merged onto GET even when the DB row had a subset.
      expect(initialMap.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'display_name' }),
          expect.objectContaining({ field: 'primary_phone' }),
        ]),
      )
      const initialFieldCount = initialMap.fields?.length ?? 0

      await setAuthSessionCookies(page, scopedToken, { locale: 'en' })
      await page.goto('/backend/config/encryption', { waitUntil: 'load' })

      await selectEntity(page, CUSTOMER_ENTITY_ID)
      await expect(page.getByRole('table')).toContainText('Display Name', { timeout: 15_000 })
      // Mandatory entity toggle and required fields are locked by module policy.
      await expect(page.getByRole('checkbox').first()).toBeDisabled()
      await expect(
        page.getByText('Module-declared encryption is required for this entity and cannot be turned off.'),
      ).toBeVisible()

      const rows = page.locator('tbody tr')
      await expect(rows).toHaveCount(initialFieldCount)
      const displayNameRow = rows.filter({ hasText: 'Display Name' }).first()
      await expect(displayNameRow.getByRole('combobox').first()).toBeDisabled()
      await expect(displayNameRow.getByRole('button', { name: 'Remove' })).toBeDisabled()
      await expect(
        displayNameRow.getByText('Required by module security policy and cannot be removed.'),
      ).toBeVisible()
      await page.getByRole('button', { name: 'Add field' }).click()
      await expect(rows).toHaveCount(initialFieldCount + 1)
      await rows.last().getByRole('combobox').first().click()

      for (const columnLabel of ['Status', 'Source', 'Lifecycle Stage']) {
        await expect(page.getByRole('option', { name: columnLabel, exact: true })).toBeVisible()
      }

      await page.getByRole('option', { name: 'Status', exact: true }).click()
      await expect(rows.last().getByRole('combobox').first()).toContainText('Status')

      const saveResponse = page.waitForResponse(
        (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === ENCRYPTION_API,
      )
      await page.getByRole('button', { name: 'Save encryption map' }).click()
      expect((await saveResponse).status()).toBe(200)
      await expect(page.getByText('Encryption map saved')).toBeVisible()

      const savedMap = await readOrgMap(request, scopedToken, CUSTOMER_ENTITY_ID)
      expect(savedMap.fields).toHaveLength(initialFieldCount + 1)
      expect(savedMap.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'display_name' }),
          expect.objectContaining({ field: 'primary_phone' }),
          expect.objectContaining({ field: 'status', hashField: null }),
        ]),
      )

      await selectEntity(page, DASHBOARD_LAYOUT_ENTITY_ID, { waitForMapResponse: true })
      await expect(page.getByText('Loading encryption map…')).toHaveCount(0, { timeout: 15_000 })
      const dashboardRows = page.locator('tbody tr')
      const dashboardRowsBefore = await dashboardRows.count()
      await page.getByRole('button', { name: 'Add field' }).click()
      await expect(dashboardRows).toHaveCount(dashboardRowsBefore + 1)
      await dashboardRows.last().getByRole('combobox').first().click()
      await expect(page.getByRole('option', { name: 'Layout Json', exact: true })).toBeVisible()

      expect(consoleWarnings).toEqual([])
    } finally {
      if (cleanup.organizationId) {
        await withClient((client) =>
          client.query('delete from encryption_maps where organization_id = $1', [cleanup.organizationId]),
        ).catch(() => undefined)
      }
      if (cleanup.userId) {
        await deleteUserAclInDb(cleanup.userId).catch(() => undefined)
        await deleteUserIfExists(request, cleanup.adminToken, cleanup.userId)
      }
      if (cleanup.roleId) {
        await deleteRoleIfExists(request, cleanup.adminToken, cleanup.roleId)
      }
      if (cleanup.organizationId) {
        await deleteOrganizationInDb(cleanup.organizationId).catch(() => undefined)
      }
    }
  })
})

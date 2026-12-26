import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: [
    'auth',
    'directory',
    'catalog',
    'workflows',
    'search',
    'feature_toggles',
    'notifications',
    'configs',
    'translations',
    'entities',
    'record_locks',
    'branding_profiles',
    'staff',
  ],
}

/**
 * TC-AUTH-13902: an admin limited to one organization cannot change tenant-wide settings.
 *
 * Tenant-wide writes require the manage feature for every organization. A role limited
 * to organization B gets 403 on those writes. The same role still gets 403 when it
 * creates a product in organization A. An unrestricted admin can still write.
 *
 * Display-only exception: sidebar preferences stay writable by a limited admin.
 */

const LIMITED_FEATURES = [
  'workflows.tasks.manage',
  'workflows.tasks.view_all',
  'workflows.manage',
  'workflows.definitions.view',
  'catalog.settings.manage',
  'catalog.products.manage',
  'catalog.products.view',
  'search.embeddings.manage',
  'search.embeddings.view',
  'search.manage',
  'search.view',
  'auth.sidebar.manage',
  'feature_toggles.manage',
  'feature_toggles.view',
  'notifications.manage',
  'configs.date_locale.manage',
  'configs.date_locale.view',
  'directory.legal_entity.manage',
  'translations.manage_locales',
  'entities.definitions.manage',
  'entities.definitions.view',
  'record_locks.manage',
  'branding_profiles.manage',
  'branding_profiles.view',
  'staff.timesheets.settings.manage',
  'staff.timesheets.view',
]

type Cleanup = {
  superadminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
  priceKindIds: string[]
}

function createCleanup(): Cleanup {
  return { superadminToken: null, userIds: [], roleIds: [], organizationIds: [], priceKindIds: [] }
}

async function createScopedUser(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; organizations: string[] | null; homeOrganizationId: string; tenantId: string },
): Promise<string> {
  const stamp = randomUUID()
  const email = `tc-auth-13902-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(20).toString('hex')}`
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `TC-AUTH-13902 ${input.label} ${stamp}`,
    tenantId: input.tenantId,
  })
  cleanup.roleIds.push(roleId)
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: LIMITED_FEATURES,
    organizations: input.organizations,
  })
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: [roleId],
  })
  cleanup.userIds.push(userId)
  return getAuthToken(request, email, password)
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  if (cleanup.superadminToken) {
    for (const priceKindId of cleanup.priceKindIds) {
      await apiRequest(request, 'DELETE', `/api/catalog/price-kinds?id=${encodeURIComponent(priceKindId)}`, {
        token: cleanup.superadminToken,
      }).catch(() => undefined)
    }
  }
  for (const userId of cleanup.userIds) await deleteUserIfExists(request, cleanup.superadminToken, userId)
  for (const roleId of cleanup.roleIds) await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  for (const organizationId of cleanup.organizationIds) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

async function expectLimitedWriteForbidden(
  request: APIRequestContext,
  token: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  data: unknown,
  message: string,
): Promise<void> {
  const response = await apiRequest(request, method, path, { token, data })
  expect(response.status(), message).toBe(403)
}

test.describe('TC-AUTH-13902: limited admins cannot change tenant-wide settings', () => {
  test('a limited admin gets 403 on tenant-wide writes and still cannot create a product in another organization', async ({ request }) => {
    const cleanup = createCleanup()
    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: homeOrganizationId } = getTokenContext(adminToken)
      const visibleOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-AUTH-13902 visible ${randomUUID()}`,
        tenantId,
      })
      cleanup.organizationIds.push(visibleOrganizationId)
      const otherOrganizationId = homeOrganizationId

      const limitedToken = await createScopedUser(request, superadminToken, cleanup, {
        label: 'limited',
        organizations: [visibleOrganizationId],
        homeOrganizationId: visibleOrganizationId,
        tenantId,
      })
      const unrestrictedToken = await createScopedUser(request, superadminToken, cleanup, {
        label: 'unrestricted',
        organizations: null,
        homeOrganizationId: visibleOrganizationId,
        tenantId,
      })

      const limitedTaskGet = await apiRequest(request, 'GET', '/api/workflows/task-settings', { token: limitedToken })
      expect(limitedTaskGet.status(), 'limited admin can still read tenant task settings').toBe(200)
      const currentTask = await readJsonSafe<{ taskPermissionsBusinessContext?: boolean }>(limitedTaskGet)

      const limitedTaskPut = await apiRequest(request, 'PUT', '/api/workflows/task-settings', {
        token: limitedToken,
        data: { taskPermissionsBusinessContext: !(currentTask?.taskPermissionsBusinessContext ?? true) },
      })
      expect(limitedTaskPut.status(), 'limited admin cannot write tenant task settings').toBe(403)

      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/workflows/command-settings',
        { enabledCommandIds: [] },
        'limited admin cannot write tenant command settings',
      )

      const stamp = Date.now()
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'POST',
        '/api/catalog/price-kinds',
        { code: `qa_13902_limited_${stamp}`, title: `QA 13902 limited ${stamp}`, displayMode: 'including-tax' },
        'limited admin cannot create a tenant-wide price kind',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/catalog/settings',
        { unitPriceDisplayEnabled: true },
        'limited admin cannot write tenant catalog settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PATCH',
        '/api/catalog/config/omnibus',
        { enabled: false },
        'limited admin cannot write tenant omnibus settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/catalog/ai-categorization/settings',
        {
          settings: {
            enabled: false,
            applyMode: 'suggest',
            autoApplyThreshold: 0.85,
            autoSuggestOnCreate: false,
          },
        },
        'limited admin cannot write tenant AI categorization settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/staff/timesheets/settings',
        {},
        'limited admin cannot write tenant timesheet settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/feature_toggles/overrides',
        { toggleId: randomUUID(), isOverride: true, overrideValue: false },
        'limited admin cannot write tenant feature-toggle overrides',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'POST',
        '/api/search/embeddings',
        { autoIndexingEnabled: true },
        'limited admin cannot write tenant embedding settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'POST',
        '/api/search/settings/global-search',
        { enabledStrategies: ['fulltext'] },
        'limited admin cannot write tenant global-search settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'POST',
        '/api/notifications/settings',
        { panelPath: '/backend/notifications' },
        'limited admin cannot write tenant notification delivery settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/configs/date-locale',
        { dateFormat: 'yyyy-MM-dd' },
        'limited admin cannot write tenant date-locale settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/directory/legal-entity',
        { name: `QA 13902 legal ${stamp}`, scope: 'tenant' },
        'limited admin cannot write tenant legal-entity settings',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/translations/locales',
        { locales: ['en'] },
        'limited admin cannot write tenant translation locales',
      )
      await expectLimitedWriteForbidden(
        request,
        limitedToken,
        'PUT',
        '/api/entities/entity-settings',
        { newEntitiesRestrictedByDefault: false },
        'limited admin cannot write tenant entity settings',
      )

      const recordLocksGet = await apiRequest(request, 'GET', '/api/record_locks/settings', { token: limitedToken })
      if (recordLocksGet.status() !== 404) {
        await expectLimitedWriteForbidden(
          request,
          limitedToken,
          'POST',
          '/api/record_locks/settings',
          {
            enabled: true,
            strategy: 'optimistic',
            timeoutSeconds: 300,
            heartbeatSeconds: 30,
            maxActiveLocksPerUser: 50,
            enabledResources: [],
            allowForceUnlock: true,
            allowIncomingOverride: true,
            notifyOnConflict: true,
          },
          'limited admin cannot write tenant record-lock settings',
        )
      }

      const brandingGet = await apiRequest(request, 'GET', '/api/branding_profiles/profile', { token: limitedToken })
      if (brandingGet.status() !== 404) {
        await expectLimitedWriteForbidden(
          request,
          limitedToken,
          'PUT',
          '/api/branding_profiles/profile',
          {
            productName: `QA 13902 ${stamp}`,
            primaryColor: '#112233',
            accentColor: '#445566',
            applyToLogin: false,
            applyToPortal: false,
          },
          'limited admin cannot write tenant branding profile',
        )
        await expectLimitedWriteForbidden(
          request,
          limitedToken,
          'DELETE',
          '/api/branding_profiles/profile',
          undefined,
          'limited admin cannot delete tenant branding profile',
        )
      }

      const limitedProduct = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: limitedToken,
        data: {
          title: `QA 13902 product ${stamp}`,
          sku: `qa-13902-${stamp}`,
          organizationId: otherOrganizationId,
          description: 'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.',
        },
      })
      expect(limitedProduct.status(), 'limited admin still cannot create a product in another organization').toBe(403)

      const sidebarPut = await apiRequest(request, 'PUT', '/api/auth/sidebar/preferences', {
        token: limitedToken,
        data: { version: 1, hiddenItems: [], groupOrder: [] },
      })
      expect(sidebarPut.status(), 'sidebar preferences remain a display-only exception').toBe(200)

      const unrestrictedTaskPut = await apiRequest(request, 'PUT', '/api/workflows/task-settings', {
        token: unrestrictedToken,
        data: { taskPermissionsBusinessContext: currentTask?.taskPermissionsBusinessContext ?? true },
      })
      expect(unrestrictedTaskPut.status(), 'unrestricted admin can write tenant task settings').toBe(200)

      const unrestrictedPriceKind = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token: unrestrictedToken,
        data: { code: `qa_13902_open_${stamp}`, title: `QA 13902 open ${stamp}`, displayMode: 'including-tax' },
      })
      expect(unrestrictedPriceKind.status(), 'unrestricted admin can create a tenant-wide price kind').toBe(201)
      const created = await readJsonSafe<{ id?: string }>(unrestrictedPriceKind)
      if (created?.id) cleanup.priceKindIds.push(created.id)

      const unrestrictedCatalogSettings = await apiRequest(request, 'PUT', '/api/catalog/settings', {
        token: unrestrictedToken,
        data: { unitPriceDisplayEnabled: true },
      })
      expect(unrestrictedCatalogSettings.status(), 'unrestricted admin can write tenant catalog settings').toBe(200)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})

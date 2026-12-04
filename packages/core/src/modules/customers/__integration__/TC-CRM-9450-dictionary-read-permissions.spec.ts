import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'dictionaries', 'auth', 'directory'],
}

async function deleteCurrencyDictionaryFixture(dictionaryId: string, tenantId: string, organizationId: string) {
  await withClient(async (client) => {
    const scope = [dictionaryId, tenantId, organizationId]
    await client.query('delete from dictionary_entries where dictionary_id = $1 and tenant_id = $2 and organization_id = $3', scope)
    await client.query('delete from dictionaries where id = $1 and tenant_id = $2 and organization_id = $3', scope)
  })
}

test('TC-CRM-9450: deal-only and company-only roles can read customer dictionaries while writes stay restricted', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'superadmin')
  const tenantId = expectId(getTokenContext(adminToken).tenantId, 'Tenant context is required')
  const fixtureId = randomUUID()
  const password = `Test-${fixtureId}!`
  let organizationId: string | null = null
  let currencyDictionaryId: string | null = null
  let dealStatusEntryId: string | null = null
  let companyStatusEntryId: string | null = null
  const createdUserIds: string[] = []

  const createScopedUser = async (prefix: string, features: string[]) => {
    const email = `${prefix}-${fixtureId}@example.com`
    const userId = await createUserFixture(request, adminToken, {
      email,
      password,
      organizationId: organizationId!,
      roles: [],
    })
    createdUserIds.push(userId)
    await setUserAclVisibility(request, adminToken, {
      userId,
      organizations: [organizationId!],
      features,
    })
    return getAuthToken(request, email, password)
  }

  try {
    organizationId = await createOrganizationFixture(request, adminToken, {
      name: `TC-CRM-9450 ${fixtureId}`,
      tenantId,
    })

    const dealStatusRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/dictionaries/deal-statuses', {
      token: adminToken,
      selectedOrgId: organizationId,
      data: { value: 'qa_open', label: 'QA Open' },
    })
    expect(dealStatusRes.ok()).toBeTruthy()
    dealStatusEntryId = (await readJsonSafe<{ id?: string }>(dealStatusRes))?.id ?? null

    const statusRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/dictionaries/statuses', {
      token: adminToken,
      selectedOrgId: organizationId,
      data: { value: 'qa_active', label: 'QA Active' },
    })
    expect(statusRes.ok()).toBeTruthy()
    companyStatusEntryId = (await readJsonSafe<{ id?: string }>(statusRes))?.id ?? null

    const currencyDictRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/dictionaries', {
      token: adminToken,
      selectedOrgId: organizationId,
      data: { key: 'currency', name: 'Currencies' },
    })
    expect(currencyDictRes.ok()).toBeTruthy()
    currencyDictionaryId = (await readJsonSafe<{ id?: string }>(currencyDictRes))?.id ?? null
    if (currencyDictionaryId) {
      const currencyEntryRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/dictionaries/${currencyDictionaryId}/entries`,
        {
          token: adminToken,
          selectedOrgId: organizationId,
          data: { value: 'USD', label: 'US Dollar' },
        },
      )
      expect(currencyEntryRes.ok()).toBeTruthy()
    }

    const dealViewerToken = await createScopedUser('qa-crm-9450-deals', ['customers.deals.view', 'dashboards.view'])
    const companyViewerToken = await createScopedUser('qa-crm-9450-companies', ['customers.companies.view', 'dashboards.view'])
    const noCustomerToken = await createScopedUser('qa-crm-9450-none', ['dashboards.view'])

    // Deal-only role reads deal dictionaries, currency, and kind-settings
    for (const path of [
      '/api/customers/dictionaries/deal-statuses',
      '/api/customers/dictionaries/pipeline-stages',
      '/api/customers/dictionaries/currency',
      '/api/customers/dictionaries/kind-settings',
    ]) {
      const res = await apiRequestWithSelectedOrg(request, 'GET', path, {
        token: dealViewerToken,
        selectedOrgId: organizationId,
      })
      expect(res.status(), `deal viewer GET ${path}`).toBe(200)
    }

    // Company-only role reads company dictionaries and kind-settings
    for (const path of [
      '/api/customers/dictionaries/statuses',
      '/api/customers/dictionaries/sources',
      '/api/customers/dictionaries/lifecycle-stages',
      '/api/customers/dictionaries/industries',
      '/api/customers/dictionaries/kind-settings',
    ]) {
      const res = await apiRequestWithSelectedOrg(request, 'GET', path, {
        token: companyViewerToken,
        selectedOrgId: organizationId,
      })
      expect(res.status(), `company viewer GET ${path}`).toBe(200)
    }

    // Writes still require customers.settings.manage
    const deniedWriteRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/dictionaries/deal-statuses', {
      token: dealViewerToken,
      selectedOrgId: organizationId,
      data: { value: 'qa_blocked', label: 'Blocked' },
    })
    expect(deniedWriteRes.status()).toBe(403)

    const deniedKindSettingsPatch = await apiRequestWithSelectedOrg(request, 'PATCH', '/api/customers/dictionaries/kind-settings', {
      token: companyViewerToken,
      selectedOrgId: organizationId,
      data: { kind: 'status', visibleInTags: false },
    })
    expect(deniedKindSettingsPatch.status()).toBe(403)

    // Non-customer role is denied on all dictionary reads
    for (const path of [
      '/api/customers/dictionaries/deal-statuses',
      '/api/customers/dictionaries/statuses',
      '/api/customers/dictionaries/currency',
      '/api/customers/dictionaries/kind-settings',
    ]) {
      const res = await apiRequestWithSelectedOrg(request, 'GET', path, {
        token: noCustomerToken,
        selectedOrgId: organizationId,
      })
      expect(res.status(), `non-customer GET ${path}`).toBe(403)
    }
  } finally {
    if (organizationId && dealStatusEntryId) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/dictionaries/deal-statuses/${dealStatusEntryId}`, {
        token: adminToken,
        selectedOrgId: organizationId,
      }).catch(() => undefined)
    }
    if (organizationId && companyStatusEntryId) {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/dictionaries/statuses/${companyStatusEntryId}`, {
        token: adminToken,
        selectedOrgId: organizationId,
      }).catch(() => undefined)
    }
    try {
      if (organizationId && currencyDictionaryId) {
        await deleteCurrencyDictionaryFixture(currencyDictionaryId, tenantId, organizationId)
      }
    } finally {
      for (const userId of createdUserIds) {
        await deleteUserIfExists(request, adminToken, userId)
      }
      await deleteOrganizationIfExists(request, adminToken, organizationId)
    }
  }
})

test('TC-CRM-9450: narrow dictionary readers cannot select another organization or tenant', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'superadmin')
  const fixtureId = randomUUID()
  const password = `Test-${fixtureId}!`
  const tenantIds: string[] = []
  const organizations: Array<{ tenantId: string; organizationId: string }> = []
  const userIds: string[] = []
  const cleanupRecords: Array<() => Promise<unknown>> = []

  const scopeOptions = (token: string, scope: { tenantId: string; organizationId: string }) => ({
    token,
    headers: { Cookie: `om_selected_tenant=${scope.tenantId}; om_selected_org=${scope.organizationId}` },
  })
  const createTenant = async (label: string) => {
    const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: adminToken,
      data: { name: `TC-CRM-9450 ${label} ${fixtureId}` },
    })
    expect(response.status()).toBe(201)
    const tenantId = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Tenant fixture requires an id')
    tenantIds.push(tenantId)
    return tenantId
  }
  const createScope = async (tenantId: string, label: string) => {
    const organizationId = await createOrganizationFixture(request, adminToken, {
      tenantId,
      name: `TC-CRM-9450 ${label} ${fixtureId}`,
    })
    const scope = { tenantId, organizationId }
    organizations.push(scope)
    const options = scopeOptions(adminToken, scope)
    const expectedKinds: Record<string, { id: string; value: string; label: string }> = {}
    for (const kind of ['deal-statuses', 'statuses']) {
      const value = `qa_${label}_${kind}_${fixtureId}`
      const entryLabel = `QA ${label} ${kind} ${fixtureId}`
      const response = await apiRequest(request, 'POST', `/api/customers/dictionaries/${kind}`, {
        ...options,
        data: { value, label: entryLabel },
      })
      expect(response.ok()).toBeTruthy()
      const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Dictionary fixture requires an id')
      cleanupRecords.push(() => apiRequest(request, 'DELETE', `/api/customers/dictionaries/${kind}/${id}`, options))
      expectedKinds[kind] = { id, value, label: entryLabel }
    }
    const dictionary = await apiRequest(request, 'POST', '/api/dictionaries', {
      ...options,
      data: { key: 'currency', name: `QA ${label} currencies` },
    })
    expect(dictionary.ok()).toBeTruthy()
    const currencyId = expectId((await readJsonSafe<{ id: string }>(dictionary))?.id, 'Currency fixture requires an id')
    cleanupRecords.push(() => deleteCurrencyDictionaryFixture(currencyId, tenantId, organizationId))
    const currencyValue = `qa_${label}_${fixtureId}`
    const currencyLabel = `QA ${label} currency ${fixtureId}`
    const currency = await apiRequest(request, 'POST', `/api/dictionaries/${currencyId}/entries`, {
      ...options,
      data: { value: currencyValue, label: currencyLabel },
    })
    expect(currency.ok()).toBeTruthy()
    const currencyEntryId = expectId((await readJsonSafe<{ id: string }>(currency))?.id, 'Currency entry requires an id')
    const setting = await apiRequest(request, 'PATCH', '/api/customers/dictionaries/kind-settings', {
      ...options,
      data: { kind: 'status', selectionMode: label === 'own' ? 'single' : 'multi', visibleInTags: label === 'own' },
    })
    expect(setting.ok()).toBeTruthy()
    const expectedSetting = await readJsonSafe<{ id: string; kind: string; selectionMode: string; visibleInTags: boolean; sortOrder: number }>(setting)
    const settingId = expectId(expectedSetting?.id, 'Kind setting fixture requires an id')
    cleanupRecords.push(() => withClient((client) => client.query(
      'delete from customer_dictionary_kind_settings where id = $1 and tenant_id = $2 and organization_id = $3',
      [settingId, tenantId, organizationId],
    )))
    return {
      ...scope,
      expectedKinds,
      currency: { id: currencyId, entries: [{ id: currencyEntryId, value: currencyValue, label: currencyLabel }] },
      setting: expectedSetting,
    }
  }
  const createReader = async (scope: { tenantId: string; organizationId: string }, label: string, feature: string) => {
    const email = `qa-crm-9450-${label}-${fixtureId}@example.com`
    const userId = await createUserFixture(request, adminToken, {
      email, password, organizationId: scope.organizationId, roles: [],
    })
    userIds.push(userId)
    const acl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
      ...scopeOptions(adminToken, scope),
      data: { userId, tenantId: scope.tenantId, organizations: [scope.organizationId], features: [feature], isSuperAdmin: false },
    })
    expect(acl.ok()).toBeTruthy()
    const token = await getAuthToken(request, email, password)
    expect(getTokenContext(token)).toEqual({ tenantId: scope.tenantId, organizationId: scope.organizationId })
    return token
  }

  try {
    const ownTenantId = await createTenant('own')
    const foreignTenantId = await createTenant('foreign')
    const own = await createScope(ownTenantId, 'own')
    const other = await createScope(ownTenantId, 'other')
    const foreign = await createScope(foreignTenantId, 'foreign')
    const dealReader = await createReader(own, 'deals-isolation', 'customers.deals.view')
    const companyReader = await createReader(own, 'companies-isolation', 'customers.companies.view')
    const foreignReader = await createReader(foreign, 'foreign-isolation', 'customers.companies.view')

    for (const { token, scope, kind, forbiddenScopes } of [
      { token: dealReader, scope: own, kind: 'deal-statuses', forbiddenScopes: [other, foreign] },
      { token: companyReader, scope: own, kind: 'statuses', forbiddenScopes: [other, foreign] },
      { token: foreignReader, scope: foreign, kind: 'statuses', forbiddenScopes: [own, other] },
    ]) {
      const expected = new Map<string, Record<string, unknown>>([
        [`/api/customers/dictionaries/${kind}`, { items: [expect.objectContaining(scope.expectedKinds[kind])] }],
        ['/api/customers/dictionaries/currency', scope.currency],
        ['/api/customers/dictionaries/kind-settings', { items: [scope.setting] }],
      ])
      const assertOwnRead = async (path: string, options: ReturnType<typeof scopeOptions>, allowDenied = false) => {
        const response = await apiRequest(request, 'GET', path, options)
        if (allowDenied && response.status() === 403) return
        expect(response.status(), `GET ${path}`).toBe(200)
        const body = await readJsonSafe(response)
        expect(body, `GET ${path} must return only the actor's owned records`).toEqual(expect.objectContaining(expected.get(path.split('?')[0])!))
      }
      for (const path of expected.keys()) {
        await assertOwnRead(path, scopeOptions(token, scope))
        await assertOwnRead(`${path}?organizationId=${scope.organizationId}`, scopeOptions(token, scope))
        const attempts = forbiddenScopes.flatMap((forbidden) => [
          { path, options: scopeOptions(token, { ...scope, organizationId: forbidden.organizationId }) },
          { path: `${path}?organizationId=${forbidden.organizationId}`, options: scopeOptions(token, scope) },
          { path, options: scopeOptions(token, forbidden) },
        ])
        await Promise.all(attempts.map((attempt) => assertOwnRead(attempt.path, attempt.options, true)))
        await assertOwnRead(path, scopeOptions(token, scope))
      }
    }
  } finally {
    try {
      const cleanupFailures: unknown[] = []
      for (const cleanup of cleanupRecords.reverse()) {
        try {
          const result = await cleanup()
          if (result && typeof result === 'object' && 'ok' in result) {
            const response = result as Awaited<ReturnType<typeof apiRequest>>
            expect(response.ok() || response.status() === 404, `Cleanup ${response.url()}`).toBeTruthy()
          }
        } catch (error) {
          cleanupFailures.push(error)
        }
      }
      expect(cleanupFailures, 'Every dictionary fixture must be cleaned up').toEqual([])
    } finally {
      for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId)
      for (const scope of organizations.reverse()) await deleteOrganizationIfExists(request, adminToken, scope.organizationId)
      for (const tenantId of tenantIds.reverse()) {
        await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${tenantId}`, { token: adminToken })
      }
    }
  }
})

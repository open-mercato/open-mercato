import { randomInt, randomUUID } from 'node:crypto'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMultiOrgAdmin, createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { createOrganizationFixture, setRoleAclFeatures, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['currencies', 'directory', 'auth'] }

test('TC-CUR-13082: real selected-organization precision follows feature scope', async ({ request }) => {
  const admin = await getAuthToken(request, 'superadmin')
  let actor: ScopedActor | null = null
  let denied: ScopedActor | null = null
  let outsideId: string | null = null
  const owned: Array<{ id: string; token: string; headers: Record<string, string> }> = []
  const get = (token: string, headers: Record<string, string>, code: string, query = '') => apiRequest(request, 'GET', '/api/currencies/currencies?code=' + code + '&pageSize=100' + query, { token, headers, retryTransport: false })
  try {
    actor = await createMultiOrgAdmin(request, { label: 'currency-scope-' + randomUUID(), features: ['currencies.view', 'currencies.manage'] })
    const actorTenantId = actor.tenantId
    const home = { Cookie: 'om_selected_org=' + actor.homeOrgId }
    let code = ''
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = 'Q' + String.fromCharCode(65 + randomInt(26), 65 + randomInt(26))
      const existing = await get(actor.token, home, candidate)
      expect(existing.status()).toBe(200)
      const body = await readJsonSafe<{ items?: unknown[] }>(existing)
      if (body?.items?.length === 0) { code = candidate; break }
    }
    expect(code).toMatch(/^Q[A-Z]{2}$/)
    for (const [headers, decimalPlaces] of [[home, 2], [actor.selectedOrgHeaders, 4]] as const) {
      const response = await apiRequest(request, 'POST', '/api/currencies/currencies', { token: actor.token, headers, data: { code, name: code, decimalPlaces, isActive: true }, retryTransport: false })
      expect(response.status(), await response.text()).toBe(201)
      owned.push({ id: expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'currency'), token: actor.token, headers })
    }
    const selected = await get(actor.token, actor.selectedOrgHeaders, code)
    expect(selected.status()).toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(selected))?.items).toEqual([
      expect.objectContaining({ code, decimalPlaces: 4, organizationId: actor.otherOrgId, tenantId: actor.tenantId }),
    ])
    const homeResponse = await get(actor.token, home, code, '&organizationId=' + actor.otherOrgId)
    expect(homeResponse.status()).toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(homeResponse))?.items).toEqual([
      expect.objectContaining({ code, decimalPlaces: 2, organizationId: actor.homeOrgId, tenantId: actor.tenantId }),
    ])
    const allOrganizations = { Cookie: 'om_selected_org=' + ALL_ORGANIZATIONS_COOKIE_VALUE }
    const superadminSelected = await get(admin, actor.selectedOrgHeaders, code)
    expect(superadminSelected.status()).toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(superadminSelected))?.items).toEqual([
      expect.objectContaining({ decimalPlaces: 4, organizationId: actor.otherOrgId, tenantId: actor.tenantId }),
    ])
    const superadminAll = await get(admin, allOrganizations, code)
    expect(superadminAll.status()).toBe(200)
    const allRows = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(superadminAll))?.items ?? []
    expect(allRows.map((row) => row.id)).toEqual(expect.arrayContaining(owned.map((row) => row.id)))
    expect(allRows.every((row) => row.tenantId === actorTenantId)).toBe(true)
    const ordinaryAll = await get(actor.token, allOrganizations, code)
    expect(ordinaryAll.status()).toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(ordinaryAll))?.items).toEqual([
      expect.objectContaining({ organizationId: actor.homeOrgId, decimalPlaces: 2 }),
    ])
    const missing = await get(actor.token, actor.selectedOrgHeaders, code + 'MISSING')
    expect(missing.status()).toBe(200)
    expect((await readJsonSafe<{ items?: unknown[] }>(missing))?.items).toEqual([])

    denied = await createMinimalRoleUser(request, { label: 'currency-denied', features: ['currencies.manage'] })
    await setRoleAclFeatures(request, admin, { roleId: denied.roleId, features: ['currencies.manage'], organizations: [denied.homeOrgId, actor.otherOrgId!] })
    const forbidden = await get(denied.token, actor.selectedOrgHeaders, code)
    expect(forbidden.status()).toBe(403)
    outsideId = await createOrganizationFixture(request, admin, { name: 'outside-' + randomUUID(), tenantId: actor.tenantId })
    const outside = await get(actor.token, { Cookie: 'om_selected_org=' + outsideId }, code)
    expect([403, 422]).toContain(outside.status())
    const unavailable = await get(actor.token, { Cookie: 'om_selected_org=' + randomUUID() }, code)
    expect(unavailable.status()).toBe(422)
    expect(unavailable.headers()['set-cookie']).toContain('om_selected_org=;')
    expect((await readJsonSafe<{ code?: string }>(unavailable))?.code).toBe('organization_selection_invalid')
  } finally {
    const cleanup = async (label: string, action: () => Promise<unknown>) => {
      try { await action() } catch (error) { expect.soft(String(error), label).toBe('') }
    }
    for (const currency of owned.reverse()) await cleanup('currency', async () => {
      const response = await apiRequest(request, 'DELETE', '/api/currencies/currencies?id=' + currency.id, { token: currency.token, headers: currency.headers, retryTransport: false })
      expect.soft(response.ok(), await response.text()).toBe(true)
    })
    for (const principal of [denied, actor]) if (principal) {
      await cleanup('user', () => deleteUserIfExists(request, admin, principal.userId))
      await cleanup('role', () => deleteRoleIfExists(request, admin, principal.roleId))
      await cleanup('selected organization', () => deleteOrganizationIfExists(request, admin, principal.otherOrgId))
    }
    await cleanup('outside organization', () => deleteOrganizationIfExists(request, admin, outsideId))
  }
})

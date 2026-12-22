/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveDashboardOrganization } from '../layoutScope'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const home = '00000000-0000-4000-8000-0000000000a1'
const selected = '00000000-0000-4000-8000-0000000000b2'
const auth = { tenantId: 'tenant-1', orgId: home, sub: 'dashboard-owner', isSuperAdmin: false } as AuthContext

function context(organizations: string[], method = 'GET') {
  const request = new Request('https://localhost/api/dashboards/layout', {
    method, headers: { cookie: 'om_selected_org=' + selected },
  })
  const loadAcl = jest.fn(async () => ({ isSuperAdmin: false, features: ['dashboards.*'], organizations }))
  const em = { find: async () => organizations.map((id) => ({ id, descendantIds: [], ancestorIds: [] })) }
  const container = { resolve(name: string) {
    if (name === 'em') return em
    if (name === 'rbacService') return { loadAcl }
    throw new Error('Unexpected dependency ' + name)
  } } as unknown as AwilixContainer
  return { request, container, loadAcl }
}

test('reuses the organization selected by the dispatcher for a regular admin', async () => {
  const { request, container, loadAcl } = context([home, selected])
  await resolveFeatureCheckContext({ request, container, auth })
  loadAcl.mockClear()
  expect(await resolveDashboardOrganization(request, container, auth)).toBe(selected)
  expect(loadAcl).not.toHaveBeenCalled()
})

test.each(['GET', 'PUT'])('rejects an unavailable organization on %s and clears stale cookies only on reads', async (method) => {
  const { request, container } = context([home], method)
  const response = await resolveDashboardOrganization(request, container, { ...auth, sub: 'stale-' + method })
  if (!(response instanceof Response)) throw new Error('Expected organization selection error')
  expect(response.status).toBe(422)
  expect(response.headers.has('set-cookie')).toBe(method === 'GET')
  expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
})

test('preserves the all-organizations selection for a superadmin', async () => {
  const { request, container } = context([])
  expect(await resolveDashboardOrganization(request, container, { ...auth, orgId: null, isSuperAdmin: true })).toBeNull()
})

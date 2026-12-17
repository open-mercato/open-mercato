jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({ UserRole: class UserRole {}, User: class User {} }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

import { resolveReportsOrganizationId } from '../lib/access'
import { requireTenant } from '../commands/shared'

const auth = { tenantId: 't1', orgId: 'home', sub: 'u1' }

async function status(result: ReturnType<typeof resolveReportsOrganizationId>): Promise<number | string> {
  return result.ok ? result.organizationId : result.response.status
}

describe('SEC-01: reports read the same organization scope as the rest of the app', () => {
  test('unrestricted caller without a selection reads the home organization', async () => {
    expect(await status(resolveReportsOrganizationId(auth, { selectedId: 'home', filterIds: ['home'], allowedIds: null, tenantId: 't1' }))).toBe('home')
    expect(await status(resolveReportsOrganizationId(auth, null))).toBe('home')
  })

  test('the organization switcher selection is honoured', async () => {
    expect(await status(resolveReportsOrganizationId(auth, { selectedId: 'org2', filterIds: ['org2'], allowedIds: null, tenantId: 't1' }))).toBe('org2')
  })

  test('an org-restricted caller never falls back to a hidden home organization', async () => {
    const restricted = { selectedId: null, filterIds: ['x'], allowedIds: ['x'], tenantId: 't1' }
    expect(await status(resolveReportsOrganizationId(auth, restricted))).toBe(403)
  })

  test('an org-restricted caller reads a selected visible organization', async () => {
    const restricted = { selectedId: 'x', filterIds: ['x'], allowedIds: ['x'], tenantId: 't1' }
    expect(await status(resolveReportsOrganizationId(auth, restricted))).toBe('x')
  })

  test('an explicitly empty scope is denied', async () => {
    expect(await status(resolveReportsOrganizationId(auth, { selectedId: null, filterIds: [], allowedIds: [], tenantId: 't1' }))).toBe(403)
  })

  test('no organization at all stays 400 organization_scope_required', async () => {
    expect(await status(resolveReportsOrganizationId({ tenantId: 't1', orgId: null }, { selectedId: null, filterIds: null, allowedIds: null, tenantId: 't1' }))).toBe(400)
  })

  test('a scope of another tenant is ignored', async () => {
    expect(await status(resolveReportsOrganizationId(auth, { selectedId: 'foreign', filterIds: ['foreign'], allowedIds: null, tenantId: 't2' }))).toBe('home')
  })

  test('commands refuse to write into an organization outside the ACL visibility', () => {
    const ctx = {
      auth,
      selectedOrganizationId: null,
      organizationScope: { selectedId: null, filterIds: ['x'], allowedIds: ['x'], tenantId: 't1' },
    } as never
    expect(() => requireTenant(ctx)).toThrow(expect.objectContaining({ status: 403 }))
    const allowed = { auth, selectedOrganizationId: 'x', organizationScope: { selectedId: 'x', filterIds: ['x'], allowedIds: ['x'], tenantId: 't1' } } as never
    expect(requireTenant(allowed).organizationId).toBe('x')
  })
})

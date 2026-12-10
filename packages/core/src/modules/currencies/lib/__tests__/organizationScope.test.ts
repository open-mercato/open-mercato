import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveScopedOrganizationIds } from '../organizationScope'

const homeOrgId = '11111111-1111-4111-8111-111111111111'
const selectedOrgId = '22222222-2222-4222-8222-222222222222'
const childOrgId = '33333333-3333-4333-8333-333333333333'

const scope = (overrides: Partial<OrganizationScope>): OrganizationScope => ({
  selectedId: null,
  filterIds: null,
  allowedIds: null,
  tenantId: 'tenant-1',
  ...overrides,
})

const cases: Array<[string, OrganizationScope | null | undefined, { orgId?: string | null } | null]> = [
  ['selected organization', scope({ selectedId: selectedOrgId, filterIds: [selectedOrgId, childOrgId] }), { orgId: homeOrgId }],
  ['filtered organizations', scope({ filterIds: [selectedOrgId, childOrgId] }), { orgId: homeOrgId }],
  ['explicitly empty filter', scope({ filterIds: [] }), { orgId: homeOrgId }],
  ['unrestricted scope', scope({ filterIds: null }), { orgId: homeOrgId }],
  ['missing scope falls back to home org', null, { orgId: homeOrgId }],
  ['missing scope without home org', undefined, { orgId: null }],
  ['missing scope and auth', null, null],
]

describe('resolveScopedOrganizationIds', () => {
  it.each(cases)('matches the directory organization filter for %s', (_label, input, auth) => {
    expect(resolveScopedOrganizationIds(input, auth)).toEqual(resolveOrganizationScopeFilter(input, auth).organizationIds)
  })

  it('keeps an explicitly empty filter as deny-all', () => {
    expect(resolveScopedOrganizationIds(scope({ filterIds: [] }), { orgId: homeOrgId })).toEqual([])
  })
})

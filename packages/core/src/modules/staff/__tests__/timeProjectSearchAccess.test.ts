import { asValue, createContainer } from 'awilix'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { SearchResult, SearchResultVisibilityContext } from '@open-mercato/shared/modules/search'
import { resolveStaffProjectAccess } from '../lib/time-tracking/listProjectAccess'
import { filterVisibleTimeProjects } from '../search'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../lib/time-tracking/listProjectAccess', () => ({ resolveStaffProjectAccess: jest.fn() }))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const ownProjectId = '44444444-4444-4444-8444-444444444444'
const otherProjectId = '55555555-5555-4555-8555-555555555555'
const staleProjectId = '66666666-6666-4666-8666-666666666666'
const entityId = 'staff:staff_time_project'

function result(recordId: string): SearchResult {
  return { entityId, recordId, score: 1, source: 'fulltext' } as SearchResult
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(findWithDecryption).mockResolvedValue([
    { id: ownProjectId, organizationId },
    { id: otherProjectId, organizationId },
  ] as never)
})

it('retains the member’s project and excludes unrelated and stale records', async () => {
  const em = { fork: () => em }
  const container = createContainer().register('em', asValue(em))
  const scope: SearchResultVisibilityContext = {
    entityId,
    tenantId,
    organizationId,
    results: [result(ownProjectId), result(otherProjectId), result(staleProjectId)],
    viewer: { auth: { sub: userId, tenantId, orgId: organizationId }, container },
  }
  jest.mocked(resolveStaffProjectAccess).mockResolvedValue({ canManageAll: false, projectIds: [ownProjectId], staffMemberId: 'member' })
  await expect(filterVisibleTimeProjects(scope)).resolves.toEqual([scope.results[0]])
  expect(findWithDecryption).toHaveBeenCalledWith(
    em, expect.anything(), { id: { $in: [ownProjectId, otherProjectId, staleProjectId] }, tenantId, organizationId, deletedAt: null },
    expect.anything(), { tenantId, organizationId },
  )

  jest.mocked(resolveStaffProjectAccess).mockResolvedValue({ canManageAll: true, projectIds: [], staffMemberId: null })
  await expect(filterVisibleTimeProjects(scope)).resolves.toEqual(scope.results.slice(0, 2))
})

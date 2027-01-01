import { resolveReindexOrganizationScope } from '../reindex-scope'
import {
  isSelectionRejectedByFeatureScope,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: jest.fn(),
  resolveFeatureScopedOrganizationIds: jest.fn(),
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const resolveScope = jest.mocked(resolveOrganizationScopeForRequest)
const resolveFeatures = jest.mocked(resolveFeatureScopedOrganizationIds)
const rejectedByFeature = jest.mocked(isSelectionRejectedByFeatureScope)
const args = [
  { resolve: () => ({}) }, null, new Request('http://localhost'),
  { sub: 'user', tenantId: 'tenant', orgId: 'home' }, 'tenant', ['search.embeddings.manage'],
] as unknown as Parameters<typeof resolveReindexOrganizationScope>

describe('shared reindex selection authority', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    rejectedByFeature.mockReturnValue(false)
  })

  it('distinguishes an invalid selection without evaluating feature permissions', async () => {
    resolveScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: null, filterIds: ['home'], allowedIds: ['home'], selectionRejected: true })
    expect(await resolveReindexOrganizationScope(...args)).toEqual({ ok: false, status: 403, selectionRejected: true })
    expect(resolveFeatures).not.toHaveBeenCalled()
  })

  it('keeps feature denial distinct from invalid selection', async () => {
    resolveScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: 'chosen', filterIds: ['chosen'], allowedIds: ['chosen'] })
    resolveFeatures.mockResolvedValueOnce([])
    expect(await resolveReindexOrganizationScope(...args)).toEqual({ ok: false, status: 403 })
  })

  it('keeps a bound feature-scope rejection forbidden', async () => {
    resolveScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: null, filterIds: ['home'], allowedIds: ['home'], selectionRejected: true })
    rejectedByFeature.mockReturnValueOnce(true)
    expect(await resolveReindexOrganizationScope(...args)).toEqual({ ok: false, status: 403 })
    expect(resolveFeatures).not.toHaveBeenCalled()
  })

  it('keeps an explicitly empty scope forbidden before invalid-selection handling', async () => {
    resolveScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: null, filterIds: [], allowedIds: [], selectionRejected: true })
    expect(await resolveReindexOrganizationScope(...args)).toEqual({ ok: false, status: 403 })
    expect(resolveFeatures).not.toHaveBeenCalled()
  })

  it('honors an authorized selection instead of the JWT home organization', async () => {
    resolveScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: 'chosen', filterIds: ['chosen'], allowedIds: ['chosen'] })
    resolveFeatures.mockResolvedValueOnce(['chosen'])
    expect(await resolveReindexOrganizationScope(...args)).toMatchObject({ ok: true, organizationId: 'chosen', organizationIds: ['chosen'] })
  })

  it('uses the single authorized organization when no home organization is available', async () => {
    resolveScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: null, filterIds: ['only'], allowedIds: ['only'] })
    resolveFeatures.mockResolvedValueOnce(['only'])
    const noHomeArgs: typeof args = [...args]
    noHomeArgs[3] = { ...args[3], orgId: null }
    expect(await resolveReindexOrganizationScope(...noHomeArgs)).toMatchObject({ ok: true, organizationId: 'only', organizationIds: ['only'] })
  })
})

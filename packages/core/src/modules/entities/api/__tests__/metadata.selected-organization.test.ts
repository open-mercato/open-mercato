/** @jest-environment node */
import { GET as getEntities } from '../entities'
import { GET as getDefinitions } from '../definitions.manage'

const mockFind = jest.fn()
const mockLoadAcl = jest.fn()
const mockScope = jest.fn()
const mockFieldsets = jest.fn()
const mockVersion = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (key: string) => {
    if (key === 'em') return { find: mockFind }
    if (key === 'rbacService') return { loadAcl: mockLoadAcl }
    return null
  } }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockScope(),
}))
jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({ getEntityIds: () => ({}) }))
jest.mock('@open-mercato/shared/lib/entities/system-entities', () => ({ isSystemEntitySelectable: () => true }))
jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  SYSTEM_ENTITY_RECORDS_BLOCKED_CODE: 'system_entity_records_blocked', isOrmBackedSystemEntityId: () => false,
}))
jest.mock('../../lib/fieldsets', () => ({ loadEntityFieldsetConfigs: (...args: unknown[]) => mockFieldsets(...args) }))
jest.mock('../../lib/definitions-version', () => ({ resolveEntityDefinitionsVersion: (...args: unknown[]) => mockVersion(...args) }))

const selectedScope = { tenantId: 'tenant-1', selectedId: 'selected-org', filterIds: ['selected-org'], allowedIds: ['selected-org'] }

describe('entity editor reads use the approved selected organization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockScope.mockResolvedValue(selectedScope)
    mockFind.mockResolvedValue([])
    mockLoadAcl.mockResolvedValue({ features: ['entities.*'], isSuperAdmin: false, organizations: ['selected-org'] })
    mockFieldsets.mockResolvedValue(new Map())
    mockVersion.mockResolvedValue('2026-12-01T00:00:00.000Z')
  })

  it('loads selected metadata and ACL instead of the actor home organization', async () => {
    mockFind.mockResolvedValueOnce([{
      entityId: 'demo:thing', organizationId: 'selected-org', tenantId: 'tenant-1', label: 'Selected label',
      description: 'Preserved selected description', updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    }])

    const response = await getEntities(new Request('http://x/api/entities/entities'))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ items: [{ entityId: 'demo:thing', label: 'Selected label', description: 'Preserved selected description' }] })
    expect(mockLoadAcl).toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: 'selected-org' })
    expect(mockFind.mock.calls[0][1].$and).toContainEqual({ $or: [{ organizationId: 'selected-org' }, { organizationId: null }] })
    expect(JSON.stringify(mockFind.mock.calls)).not.toContain('home-org')
  })

  it('loads field definitions, tombstones, fieldsets and version from the selected scope', async () => {
    await getDefinitions(new Request('http://x/api/entities/definitions.manage?entityId=demo:thing'))

    for (const [, where] of mockFind.mock.calls) {
      expect(where.$and).toContainEqual({ $or: [{ organizationId: 'selected-org' }, { organizationId: null }] })
    }
    expect(mockFieldsets).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: 'selected-org', tenantId: 'tenant-1' }))
    expect(mockVersion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: 'selected-org', tenantId: 'tenant-1' }))
  })

  it.each([
    ['rejected selection', { ...selectedScope, selectionRejected: true }],
    ['foreign tenant', { ...selectedScope, tenantId: 'foreign-tenant' }],
    ['empty grants', { ...selectedScope, allowedIds: [] }],
    ['selected organization outside grants', { ...selectedScope, allowedIds: ['home-org'] }],
    ['selected organization outside filter', { ...selectedScope, filterIds: ['home-org'] }],
  ])('refuses %s before reading metadata', async (_label, scope) => {
    mockScope.mockResolvedValue(scope)
    await expect(getEntities(new Request('http://x/api/entities/entities'))).rejects.toMatchObject({ status: 403 })
    await expect(getDefinitions(new Request('http://x/api/entities/definitions.manage?entityId=demo:thing'))).rejects.toMatchObject({ status: 403 })
    expect(mockFind).not.toHaveBeenCalled()
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockFieldsets).not.toHaveBeenCalled()
  })
})

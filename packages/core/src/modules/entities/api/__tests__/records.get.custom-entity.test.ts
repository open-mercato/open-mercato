/** @jest-environment node */
import { GET } from '@open-mercato/core/modules/entities/api/records'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'

const mockQE = {
  query: jest.fn(async (_entityId: string, _options: { filters?: Record<string, unknown> }) => ({
    items: [
      { id: 'rec-1', cf_date: '1', cf_how_long: 2, updated_at: new Date('2026-03-01T00:00:00Z'), created_at: '2024-10-03T00:00:00Z' },
    ],
    total: 1,
    page: 1,
    pageSize: 50,
  })),
}

function defRow(key: string, kind: string) {
  return {
    key,
    kind,
    isActive: true,
    deletedAt: null,
    organizationId: 'org',
    tenantId: 't1',
    updatedAt: new Date('2024-10-01T00:00:00Z'),
  }
}

const mockEm = {
  find: jest.fn(async (entityClass: unknown) => (
    entityClass === CustomFieldDef ? [defRow('date', 'boolean'), defRow('how_long', 'integer')] : []
  )),
  findOne: jest.fn(async () => ({ id: 'ce-1', entityId: 'example:custom' })),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (k: string) => (k === 'queryEngine' ? mockQE : mockEm) }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: () => ({ orgId: 'org', tenantId: 't1', roles: ['admin'] }) }))

describe('GET /api/entities/records for custom entities', () => {
  beforeEach(() => { jest.clearAllMocks() })

  it('returns items with bare keys (no cf_ prefix) and passes bare-key filters to QE', async () => {
    const url = 'http://x/api/entities/records?entityId=example:custom&page=1&pageSize=50&sortField=id&sortDir=asc&date=1&how_long=2'
    const req = new Request(url)
    const res = await GET(req)
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(Array.isArray(json.items)).toBe(true)
    expect(json.items[0]).toMatchObject({
      id: 'rec-1', date: true, how_long: 2,
      updated_at: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
    })
    expect(mockQE.query).toHaveBeenCalledWith('example:custom', expect.objectContaining({ fields: ['id', 'updated_at'] }))

    // QE called with filters containing bare keys when custom entity
    expect(mockQE.query).toHaveBeenCalled()
    const firstCall = mockQE.query.mock.calls[0] as [string, { filters?: Record<string, unknown> }]
    const [, opts] = firstCall
    expect(opts?.filters).toMatchObject({ date: true, how_long: '2' })
  })

  it.each(['', '&withDeleted=true', '&withDeleted=1', '&withDeleted=yes', '&withDeleted=false'])('always hides deleted records for a generic list (%s)', async (flag) => {
    const res = await GET(new Request(`http://x/api/entities/records?entityId=example:custom${flag}`))
    expect(res.status).toBe(200)
    expect(mockQE.query).toHaveBeenCalledWith('example:custom', expect.objectContaining({
      withDeleted: false,
      tenantId: 't1',
    }))
  })

  it('keeps full exports default-hidden even when withDeleted=true', async () => {
    const res = await GET(new Request('http://x/api/entities/records?entityId=example:custom&withDeleted=true&format=json&exportScope=full'))
    expect(res.status).toBe(200)
    expect(mockQE.query).toHaveBeenCalled()
    for (const [, options] of mockQE.query.mock.calls) {
      expect(options).toEqual(expect.objectContaining({ withDeleted: false, tenantId: 't1' }))
    }
  })

})

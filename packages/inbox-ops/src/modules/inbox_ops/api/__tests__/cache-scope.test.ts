/** @jest-environment node */

const mockResolveRequestContext = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockCount = jest.fn()
const mockCategoryRows = jest.fn()
const mockEntries = new Map<string, { value: unknown; tags: string[] }>()

const mockCache = {
  get: jest.fn(async (key: string) => mockEntries.get(key)?.value ?? null),
  set: jest.fn(async (key: string, value: unknown, options: { tags: string[] }) => {
    mockEntries.set(key, { value, tags: options.tags })
  }),
  deleteByTags: jest.fn(async (tags: string[]) => {
    let deleted = 0
    for (const [key, entry] of mockEntries) {
      if (entry.tags.some((tag) => tags.includes(tag))) {
        mockEntries.delete(key)
        deleted += 1
      }
    }
    return deleted
  }),
}

const mockEm = {
  count: mockCount,
  getKysely: () => ({
    selectFrom: () => {
      const filters = new Map<string, unknown>()
      const query = {
        select: () => query,
        where: (field: string, _operator: string, value: unknown) => {
          filters.set(field, value)
          return query
        },
        groupBy: () => query,
        execute: () => mockCategoryRows(Object.fromEntries(filters)),
      }
      return query
    },
  }),
}

jest.mock('../routeHelpers', () => ({
  resolveRequestContext: (...args: unknown[]) => mockResolveRequestContext(...args),
  UnauthorizedError: class extends Error {},
  handleRouteError: (error: unknown) => { throw error },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: (_tenantId: string, callback: () => unknown) => callback(),
}))

import { GET as getCounts } from '../proposals/counts/route'
import { GET as getSettings } from '../settings/route'
import {
  createCountsCacheKey,
  createCountsCacheTag,
  createSettingsCacheKey,
  createSettingsCacheTag,
  invalidateCountsCache,
  invalidateSettingsCache,
  resolveCache,
} from '../../lib/cache'

function selectOrganization(organizationId: string) {
  mockResolveRequestContext.mockResolvedValue({
    tenantId: 'tenant-1',
    organizationId,
    scope: { tenantId: 'tenant-1', organizationId },
    em: mockEm,
    container: { resolve: () => mockCache },
  })
}

describe('InboxOps organization-scoped response caches', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEntries.clear()
    mockCount.mockImplementation(async (_entity: unknown, filter: { organizationId: string; status: string }) => {
      if (filter.status !== 'pending') return 0
      return filter.organizationId === 'org-a' ? 3 : 7
    })
    mockCategoryRows.mockImplementation(async (filter: { organization_id: string }) => [
      { category: 'rfq', count: filter.organization_id === 'org-a' ? '3' : '7' },
    ])
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, scope: { organizationId: string }) => ({
      id: `settings-${scope.organizationId}`,
      inboxAddress: `ops-${scope.organizationId}@example.com`,
      isActive: true,
      workingLanguage: scope.organizationId === 'org-a' ? 'en' : 'pl',
      webhookSecret: null,
      updatedAt: new Date('2026-12-10T00:00:00.000Z'),
    }))
  })

  it('keeps status and category counts separate on cache hits and invalidates every organization with the tenant tag', async () => {
    mockEntries.set(createCountsCacheKey('tenant-1'), {
      value: { pending: 99, byCategory: { rfq: 99 } },
      tags: [createCountsCacheTag('tenant-1')],
    })

    for (const organizationId of ['org-a', 'org-b', 'org-a', 'org-b']) {
      selectOrganization(organizationId)
      const response = await getCounts(new Request('http://localhost/api/inbox_ops/proposals/counts'))
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      expect(body).toMatchObject({
        pending: organizationId === 'org-a' ? 3 : 7,
        byCategory: { rfq: organizationId === 'org-a' ? 3 : 7 },
        partial: 0,
        accepted: 0,
        rejected: 0,
      })
    }

    expect(mockCount).toHaveBeenCalledTimes(8)
    expect(mockCategoryRows).toHaveBeenCalledTimes(2)
    expect(mockCategoryRows).toHaveBeenCalledWith(expect.objectContaining({ organization_id: 'org-a', tenant_id: 'tenant-1' }))
    expect(mockCategoryRows).toHaveBeenCalledWith(expect.objectContaining({ organization_id: 'org-b', tenant_id: 'tenant-1' }))

    await invalidateCountsCache(resolveCache({ resolve: () => mockCache }), 'tenant-1')
    expect(mockEntries.size).toBe(0)
  })

  it('keeps settings separate on cache hits and invalidates every organization with the tenant tag', async () => {
    mockEntries.set(createSettingsCacheKey('tenant-1'), {
      value: { settings: { id: 'legacy-settings', inboxAddress: 'legacy@example.com' } },
      tags: [createSettingsCacheTag('tenant-1')],
    })

    for (const organizationId of ['org-a', 'org-b', 'org-a', 'org-b']) {
      selectOrganization(organizationId)
      const response = await getSettings(new Request('http://localhost/api/inbox_ops/settings'))
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      expect(body).toMatchObject({
        settings: {
          id: `settings-${organizationId}`,
          inboxAddress: `ops-${organizationId}@example.com`,
          workingLanguage: organizationId === 'org-a' ? 'en' : 'pl',
          webhookSecretSet: false,
        },
      })
    }

    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(2)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: 'org-a', deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-a' },
    )
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: 'org-b', deletedAt: null },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )

    await invalidateSettingsCache(resolveCache({ resolve: () => mockCache }), 'tenant-1')
    expect(mockEntries.size).toBe(0)
  })
})

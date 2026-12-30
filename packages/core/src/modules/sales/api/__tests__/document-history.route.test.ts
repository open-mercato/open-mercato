/** @jest-environment node */

const mockRbac: {
  userHasAllFeatures: jest.Mock
  resolveFeatureOrganizationAccess?: jest.Mock
} = {
  userHasAllFeatures: jest.fn(),
}
const mockActionLogService = {
  list: jest.fn(),
}
const mockEm = {
  fork: jest.fn(() => mockEm),
  find: jest.fn(async () => []),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockActionLogService
      if (token === 'em') return mockEm
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogActorNames: jest.fn(async () => ({})),
}))

import { loadAuditLogActorNames } from '@open-mercato/core/modules/audit_logs/api/audit-logs/display'
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GET } from '../document-history/route'

const DOCUMENT_ID = '22222222-2222-4222-8222-222222222222'

function requestFor(kind: 'order' | 'quote') {
  return new Request(`http://localhost/api/sales/document-history?kind=${kind}&id=${DOCUMENT_ID}`)
}

describe('sales document-history route authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete mockRbac.resolveFeatureOrganizationAccess
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-1',
      allowedIds: ['org-1'],
      filterIds: ['org-1'],
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogService.list.mockResolvedValue({ items: [] })
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: DOCUMENT_ID, organizationId: 'org-1' })
  })

  it.each([
    ['order', 'sales.orders.view'],
    ['quote', 'sales.quotes.view'],
  ] as const)('requires %s history readers to have %s', async (kind, requiredFeature) => {
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)

    const response = await GET(requestFor(kind))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', [requiredFeature], {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockActionLogService.list).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('continues to load history for a user with the matching document view feature', async () => {
    const response = await GET(requestFor('quote'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ items: [] })
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.quotes.view'], {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'sales.quote',
      resourceId: DOCUMENT_ID,
    }))
  })

  it('uses the individual audit row to resolve history actors with the same stored ID', async () => {
    const actorUserId = '11111111-1111-4111-8111-111111111111'
    const userLog = {
      id: 'user-log',
      commandId: 'sales.orders.update',
      actorUserId,
      contextJson: { actorSubject: actorUserId },
      createdAt: new Date('2026-01-02T00:00:00Z'),
    }
    const keyLog = {
      ...userLog,
      id: 'key-log',
      contextJson: { actorSubject: `api_key:${actorUserId}` },
      createdAt: new Date('2026-01-01T00:00:00Z'),
    }
    mockActionLogService.list.mockResolvedValue({ items: [userLog, keyLog] })
    jest.mocked(loadAuditLogActorNames).mockResolvedValueOnce({ 'key-log': 'API key: Importer' })

    const response = await GET(requestFor('order'))

    expect(response.status).toBe(200)
    expect(loadAuditLogActorNames).toHaveBeenCalledWith(mockEm, [userLog, keyLog], expect.anything())
    const { items } = await response.json()
    expect(items.map((item: { actor: { label: string } }) => item.actor.label)).toEqual([
      'system',
      'API key: Importer',
    ])
  })

  it('loads history under the "all organizations" scope by dropping the org filter', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: true,
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      allowedIds: null,
      filterIds: null,
    })

    const response = await GET(requestFor('order'))

    expect(response.status).toBe(200)
    // No concrete org is required — the RBAC check runs tenant-wide (super-admin)
    // and the log query is scoped by tenant + resource only.
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.orders.view'], {
      tenantId: 'tenant-1',
      organizationId: null,
    })
    expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: undefined,
      resourceKind: 'sales.order',
      resourceId: DOCUMENT_ID,
    }))
    const noteFilter = (findWithDecryption as jest.Mock).mock.calls[0][2]
    expect(noteFilter).not.toHaveProperty('organizationId')
  })

  it('denies an explicit empty scope before RBAC, action-log, or note data calls', async () => {
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: null,
      allowedIds: [],
      filterIds: [],
      tenantId: 'tenant-1',
    })

    const response = await GET(requestFor('order'))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockActionLogService.list).not.toHaveBeenCalled()
    expect(mockEm.fork).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  describe('document visibility', () => {
    function useRestrictedScopeWithoutHomeOrganization() {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'api-key-1',
        tenantId: 'tenant-1',
        orgId: null,
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: ['org-a', 'org-b'],
        filterIds: ['org-a', 'org-b'],
        tenantId: 'tenant-1',
      })
    }

    it('returns 404 without reading history when a restricted caller cannot see the document', async () => {
      useRestrictedScopeWithoutHomeOrganization()
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(404)
      await expect(response.json()).resolves.toEqual({ error: 'Document not found.' })
      const [, , documentWhere] = (findOneWithDecryption as jest.Mock).mock.calls[0]
      expect(documentWhere).toEqual({
        id: DOCUMENT_ID,
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-a', 'org-b'] },
        deletedAt: null,
      })
      expect(mockActionLogService.list).not.toHaveBeenCalled()
      expect(findWithDecryption).not.toHaveBeenCalled()
    })

    it('scopes the action log to the document organization for a restricted caller without a selected organization', async () => {
      useRestrictedScopeWithoutHomeOrganization()
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: DOCUMENT_ID, organizationId: 'org-b' })

      const response = await GET(requestFor('quote'))

      expect(response.status).toBe(200)
      expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-b',
        resourceKind: 'sales.quote',
        resourceId: DOCUMENT_ID,
      }))
      const noteFilter = (findWithDecryption as jest.Mock).mock.calls[0][2]
      expect(noteFilter.organizationId).toBe('org-b')
    })

    it('looks the document up in the selected organization only', async () => {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(404)
      const [, , documentWhere] = (findOneWithDecryption as jest.Mock).mock.calls[0]
      expect(documentWhere.organizationId).toEqual({ $in: ['org-1'] })
      expect(mockActionLogService.list).not.toHaveBeenCalled()
    })

    it('finds a document in a descendant of the selected organization and reads its history there', async () => {
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: 'org-parent',
        allowedIds: ['org-parent', 'org-child'],
        filterIds: ['org-parent', 'org-child'],
      })
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: DOCUMENT_ID, organizationId: 'org-child' })

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(200)
      const [, , documentWhere] = (findOneWithDecryption as jest.Mock).mock.calls[0]
      expect(documentWhere.organizationId).toEqual({ $in: ['org-parent', 'org-child'] })
      expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-child' }))
      expect((findWithDecryption as jest.Mock).mock.calls[0][2].organizationId).toBe('org-child')
    })

    it('looks the document up tenant-wide for an unrestricted "all organizations" caller', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: null,
        isSuperAdmin: true,
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: null,
        filterIds: null,
      })
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: DOCUMENT_ID, organizationId: 'org-c' })

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(200)
      const [, , documentWhere] = (findOneWithDecryption as jest.Mock).mock.calls[0]
      expect(documentWhere).toEqual({ id: DOCUMENT_ID, tenantId: 'tenant-1', deletedAt: null })
      expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({ organizationId: undefined }))
    })
  })
  describe('action-log read scope (characterization: sales stays on the deprecated list)', () => {
    function lastListQuery(): Record<string, unknown> {
      return mockActionLogService.list.mock.calls.at(-1)?.[0] as Record<string, unknown>
    }

    it('reads the selected organization of the tenant', async () => {
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: 'org-2',
        allowedIds: ['org-1', 'org-2'],
        filterIds: ['org-2'],
      })
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: DOCUMENT_ID, organizationId: 'org-2' })

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(200)
      expect(lastListQuery()).toEqual(expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-2',
        resourceKind: 'sales.order',
        resourceId: DOCUMENT_ID,
        includeRelated: true,
      }))
    })

    it('reads the whole tenant under "all organizations"', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: true })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({ selectedId: null, allowedIds: null, filterIds: null })

      await GET(requestFor('order'))

      expect(lastListQuery()).toEqual(expect.objectContaining({ tenantId: 'tenant-1', organizationId: undefined }))
    })

    it('reads the home organization when nothing is selected', async () => {
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({ selectedId: null, allowedIds: null, filterIds: null })

      await GET(requestFor('quote'))

      expect(lastListQuery()).toEqual(expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }))
    })

    it('reads the document organization for a restricted reader with no selection and no home organization', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: null })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: ['org-1', 'org-2'],
        filterIds: ['org-1', 'org-2'],
      })

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(200)
      expect(lastListQuery()).toEqual(expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }))
      const noteFilter = (findWithDecryption as jest.Mock).mock.calls[0][2]
      expect(noteFilter).toEqual(expect.objectContaining({ organizationId: 'org-1' }))
    })

    it('reads the document organization when the home organization is outside the visible organizations', async () => {
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: ['org-2'],
        filterIds: ['org-2'],
      })
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ id: DOCUMENT_ID, organizationId: 'org-2' })

      await GET(requestFor('order'))

      expect(lastListQuery()).toEqual(expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-2' }))
    })

    it('returns history for a deleted source document without loading the document', async () => {
      mockActionLogService.list.mockResolvedValue({
        items: [{
          id: 'log-1',
          commandId: 'sales.orders.delete',
          actionLabel: 'Delete order',
          resourceKind: 'sales.order',
          resourceId: DOCUMENT_ID,
          actorUserId: null,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          snapshotBefore: null,
          snapshotAfter: null,
          changesJson: null,
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
        }],
      })

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.items.map((entry: { id: string }) => entry.id)).toEqual(['log-1'])
      expect((findWithDecryption as jest.Mock).mock.calls.map((call) => call[1].name)).toEqual(['SalesNote'])
    })
  })

  describe('all-organizations permission scoping (#13913)', () => {
    it('narrows document lookup to organizations holding the document view feature and denies org A', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-b',
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: null,
        filterIds: null,
        tenantId: 'tenant-1',
      })
      mockRbac.resolveFeatureOrganizationAccess = jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => ['org-b'],
      }))
      mockEm.find.mockResolvedValueOnce([
        { id: 'org-a', ancestorIds: [] },
        { id: 'org-b', ancestorIds: [] },
      ])
      ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(null)

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(404)
      const [, , documentWhere] = (findOneWithDecryption as jest.Mock).mock.calls[0]
      expect(documentWhere).toEqual({
        id: DOCUMENT_ID,
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-b'] },
        deletedAt: null,
      })
      expect(mockActionLogService.list).not.toHaveBeenCalled()
      expect(findWithDecryption).not.toHaveBeenCalled()
    })

    it('returns 403 under all-organizations when no visible organization grants the feature', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-b',
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: null,
        filterIds: null,
        tenantId: 'tenant-1',
      })
      mockRbac.resolveFeatureOrganizationAccess = jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => [],
      }))
      mockEm.find.mockResolvedValueOnce([
        { id: 'org-a', ancestorIds: [] },
        { id: 'org-b', ancestorIds: [] },
      ])

      const response = await GET(requestFor('quote'))

      expect(response.status).toBe(403)
      expect(findOneWithDecryption).not.toHaveBeenCalled()
      expect(mockActionLogService.list).not.toHaveBeenCalled()
    })

    it('uses per-organization feature resolution when selectedId expands to descendant organizations (org-pinned API key)', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'api_key:key-1',
        tenantId: 'tenant-1',
        orgId: 'org-parent',
        isApiKey: true,
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: 'org-parent',
        allowedIds: ['org-parent', 'org-child'],
        filterIds: ['org-parent', 'org-child'],
        tenantId: 'tenant-1',
      })
      mockRbac.resolveFeatureOrganizationAccess = jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => ['org-parent'],
      }))
      mockEm.find.mockResolvedValueOnce([
        { id: 'org-parent', ancestorIds: [] },
        { id: 'org-child', ancestorIds: ['org-parent'] },
      ])
      ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(null)

      const response = await GET(requestFor('order'))

      expect(response.status).toBe(404)
      expect(mockRbac.resolveFeatureOrganizationAccess).toHaveBeenCalled()
      const [, , documentWhere] = (findOneWithDecryption as jest.Mock).mock.calls[0]
      expect(documentWhere).toEqual({
        id: DOCUMENT_ID,
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-parent'] },
        deletedAt: null,
      })
    })

    it('returns org-B history under All organizations and passes requiredFeature and document.organizationId to recordAccess even when dispatcher pre-binds empty RouteFeatureContext', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-a',
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        allowedIds: null,
        filterIds: null,
        tenantId: 'tenant-1',
      })
      mockRbac.resolveFeatureOrganizationAccess = jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => ['org-b'],
      }))
      mockEm.find.mockResolvedValueOnce([
        { id: 'org-a', ancestorIds: [] },
        { id: 'org-b', ancestorIds: [] },
      ])
      ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({ id: DOCUMENT_ID, organizationId: 'org-b' })
      mockActionLogService.list.mockResolvedValueOnce({ items: [] })

      const capturedSubjects: Array<{ requiredFeatures: readonly string[]; effectiveOrganizationId: string | null }> = []
      const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
      ;(createRequestContainer as jest.Mock).mockResolvedValueOnce({
        hasRegistration: (token: string) => token === 'accessScopeQueryHook',
        resolve: (token: string) => {
          if (token === 'rbacService') return mockRbac
          if (token === 'actionLogService') return mockActionLogService
          if (token === 'em') return mockEm
          if (token === 'accessScopeQueryHook') {
            return {
              governs: () => true,
              decide: async (
                _entityId: string,
                subject: { requiredFeatures: readonly string[]; effectiveOrganizationId: string | null },
              ) => {
                capturedSubjects.push(subject)
                return { kind: 'unrestricted' }
              },
            }
          }
          return null
        },
      })

      const req = requestFor('order')
      bindRouteFeatureContext(req, { requireFeatures: [], effectiveOrganizationId: null })
      const response = await GET(req)

      expect(response.status).toBe(200)
      expect(capturedSubjects).toEqual([
        expect.objectContaining({
          requiredFeatures: ['sales.orders.view'],
          effectiveOrganizationId: 'org-b',
        }),
      ])
      expect(mockActionLogService.list).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-b',
      }))
    })
  })
})

/** @jest-environment node */
import { getAuthFromRequest as getAuthFromRequestMock } from '@open-mercato/shared/lib/auth/server'
import { resolveFeatureCheckContext as resolveFeatureCheckContextMock } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { describeReadScopeCharacterization } from './readScopeCharacterization'
import { GET } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/export/route'
import { actionLogListSchema } from '@open-mercato/core/modules/audit_logs/data/validators'
import {
  DATA_EXPORT_ACTION_LABEL_FALLBACK,
  DATA_EXPORT_COMMAND_ID,
} from '@open-mercato/shared/lib/crud/export-audit'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import {
  loadCustomerAuditRedactionContext,
  redactCustomerAuditEntry,
} from '@open-mercato/core/modules/customers/lib/auditRedaction'

const mockRbac = { userHasAllFeatures: jest.fn(), resolveFeatureOrganizationAccess: jest.fn() }
const mockActionLogs = { list: jest.fn(), log: jest.fn(async () => ({ id: 'export-audit-1' })) }
const mockEm = {}
let actionLogRegistrationVisible = true
// Mirrors the real DI registration in `customers/di.ts` against the generic
// `actionLogRedactionProvider` extension point (see
// `audit_logs/lib/actionLogRedaction.ts`) — a missing token simulates the
// customers module being disabled (see the "customers module disabled" test
// below).
const mockActionLogRedactionProvider = {
  loadContext: loadCustomerAuditRedactionContext,
  redactEntry: redactCustomerAuditEntry,
}
// Toggled by the "customers module disabled" test — mirrors Awilix throwing on
// an unregistered token, which is exactly what `tryResolve` guards against.
let customersModuleEnabled = true
let mockActionLogRedactors: unknown = null

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: (token: string) => {
      if (token === 'actionLogService') return actionLogRegistrationVisible
      if (token === 'actionLogRedactionProvider') return customersModuleEnabled
      return token === 'rbacService' || token === 'em' || token === 'actionLogRedactors'
    },
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockActionLogs
      if (token === 'em') return mockEm
      if (token === 'actionLogRedactors') return mockActionLogRedactors
      if (token === 'actionLogRedactionProvider') {
        if (!customersModuleEnabled) throw new Error('AwilixResolutionError: Could not resolve actionLogRedactionProvider')
        return mockActionLogRedactionProvider
      }
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogDisplayMaps: jest.fn(),
}))

function makeRequest(url: string) {
  return new Request(url, { method: 'GET' })
}

describe('GET /api/audit_logs/audit-logs/actions/export', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
    customersModuleEnabled = true
    actionLogRegistrationVisible = true
    mockActionLogs.log.mockResolvedValue({ id: 'export-audit-1' })
    mockActionLogRedactors = null
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-1',
      scope: { allowedIds: null },
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
    expect(res.status).toBe(401)
  })


  it.each(['semicolon', 'comma', undefined])('supports an explicit CSV delimiter %s with unchanged columns', async (delimiter) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockActionLogs.list.mockResolvedValue({ items: [], total: 0 })
    const query = delimiter ? `?csvDelimiter=${delimiter}` : ''
    const response = await GET(makeRequest(`http://localhost/api/audit_logs/audit-logs/actions/export${query}`))
    expect(response.status).toBe(200)
    const expected = delimiter === 'semicolon'
      ? '\uFEFFWhen;User;Action;Field;Old Value;New Value;Source'
      : 'When,User,Action,Field,Old Value,New Value,Source'
    expect(Buffer.from(await response.arrayBuffer()).toString('utf8')).toBe(expected)
    expect(response.headers.get('content-disposition')).toContain('changelog-export.csv')
  })

  it.each(['tab', '', 'comma&csvDelimiter=semicolon'])('rejects invalid or repeated delimiter %j before reading logs', async (value) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const response = await GET(makeRequest(`http://localhost/api/audit_logs/audit-logs/actions/export?csvDelimiter=${value}`))
    expect(response.status).toBe(400)
    expect(mockActionLogs.list).not.toHaveBeenCalled()
  })

  it('returns 400 (not 500) when a filter fails uuid validation', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const parsed = actionLogListSchema.safeParse({ actorUserId: 'not-a-uuid' })
    if (parsed.success) throw new Error('expected actionLogListSchema to reject a non-uuid actorUserId')
    mockActionLogs.list.mockRejectedValueOnce(parsed.error)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export?actorUserId=not-a-uuid'))
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toBe('Validation failed')
  })

  // Regression for issue #3817 — the CSV export shares the read routes' scope handling, so
  // a tenant-less caller holding `audit_logs.view_tenant` could download every tenant's
  // decrypted action-log rows as a file.
  //
  // Null, omitted and empty-string tenant are all exercised: `.ai/lessons.md` (2026-07-11)
  // records that covering only explicit null misses the omitted-scope path.
  const tenantlessAuthContexts: Array<[string, Record<string, unknown>]> = [
    ['explicit null tenantId', { sub: 'user-1', tenantId: null, orgId: null }],
    ['omitted tenantId', { sub: 'user-1', orgId: null }],
    ['empty-string tenantId', { sub: 'user-1', tenantId: '', orgId: null }],
  ]

  describe.each(tenantlessAuthContexts)('tenant-less non-superadmin caller (%s)', (_label, authContext) => {
    it('is rejected with 403 before any rows are exported', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue(authContext)
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(403)
      expect(mockActionLogs.list).not.toHaveBeenCalled()
    })
  })

  // An `audit_logs.view_tenant` holder whose organization visibility list is explicitly empty
  // resolves to no default organization, which used to drop the organization predicate and
  // export every organization's action logs in the tenant. Deny it the way undo/redo do.
  describe('explicitly empty organization scope', () => {
    const emptyScopes: Array<[string, Record<string, unknown>]> = [
      ['allowedIds: []', { selectedId: null, filterIds: null, allowedIds: [] }],
      ['filterIds: []', { selectedId: null, filterIds: [], allowedIds: null }],
    ]

    it.each(emptyScopes)('is rejected with 403 before the action-log service is reached (%s)', async (_label, scope) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({ organizationId: null, scope })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(403)
      expect(mockActionLogs.list).not.toHaveBeenCalled()
    })

    it('keeps the unrestricted all-organizations read unnarrowed', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: { selectedId: null, filterIds: null, allowedIds: null },
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(200)
      expect(mockActionLogs.list).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1', organizationId: undefined, actorSubject: undefined }),
      )
    })
  })

  it('preserves the intentional cross-tenant export for a tenant-less superadmin', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
      isSuperAdmin: true,
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: undefined }))
  })

  it('renders active, revoked, unresolved and actorless rows without ever showing a raw id', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({
      actors: {
        'log-1': 'API key: import',
        'log-2': 'API key: legacy-import (revoked)',
      },
      tenants: {},
      organizations: {},
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        { id: 'log-1', createdAt: new Date('2026-01-01T00:00:00.000Z'), actorUserId: 'active-key', actionLabel: 'Updated order', commandId: 'sales.orders.update' },
        { id: 'log-2', createdAt: new Date('2026-01-02T00:00:00.000Z'), actorUserId: 'revoked-key', actionLabel: 'Updated order', commandId: 'sales.orders.update' },
        { id: 'log-3', createdAt: new Date('2026-01-03T00:00:00.000Z'), actorUserId: 'ghost-user', actionLabel: 'Updated order', commandId: 'sales.orders.update' },
        { id: 'log-4', createdAt: new Date('2026-01-04T00:00:00.000Z'), actorUserId: null, actionLabel: 'System cleanup', commandId: 'system.cleanup' },
      ],
      total: 4,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
    expect(res.status).toBe(200)
    const csv = await res.text()

    expect(csv).toContain('API key: import')
    expect(csv).toContain('API key: legacy-import (revoked)')
    expect(csv).toContain('Unknown user')
    expect(csv).toContain('System')
    expect(csv).not.toContain('active-key')
    expect(csv).not.toContain('revoked-key')
    expect(csv).not.toContain('ghost-user')
  })

  it('leaves a tenant-scoped caller tenant-filtered as before', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }))
  })

  // Regression for issue #8887 — the CSV export fed snapshotBefore/changesJson
  // straight into the row builder, so a private email's subject/body change
  // leaked as a "title"/"body" row to any viewer with audit_logs.view_tenant.
  it('strips a private email title/body change from the exported rows when the viewer is not the author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        {
          id: 'action-1',
          commandId: 'cmd-1',
          actionLabel: 'Update interaction',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'customers.interaction',
          resourceId: 'interaction-1',
          createdAt: new Date('2024-06-15T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-2',
              title: 'Old private subject',
              body: 'Old private body',
            },
          },
          changesJson: { title: { from: 'Old private subject', to: 'New private subject' } },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).not.toContain('Old private subject')
    expect(csv).not.toContain('New private subject')
  })

  // Regression for @pkarw's review on #8978 (pullrequestreview-5909076861,
  // pullrequestreview-5909263810) — a stored `customers.interaction`
  // snapshot's own `visibility` describes the state AT THE TIME that audit
  // entry was recorded, which a later shared→private revocation can make
  // stale. Covers the CSV export response boundary, not just the JSON route.
  describe('live-authority revocation in the CSV export', () => {
    afterEach(() => {
      delete (mockEm as Record<string, unknown>).find
    })

    function mockLiveInteraction(row: Record<string, unknown> | null) {
      const find = jest.fn(async (_entityName: unknown, where: Record<string, unknown>) => {
        const idFilter = where?.id as { $in?: string[] } | undefined
        if (row && idFilter?.$in?.includes(row.id as string)) return [row]
        return []
      })
      ;(mockEm as Record<string, unknown>).find = find
      return find
    }

    it('hides a shared-at-the-time email after it has been revoked to private', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      const find = mockLiveInteraction({
        id: 'interaction-revoked',
        visibility: 'private',
        authorUserId: 'user-2',
        channelId: null,
        entity: 'person-1',
      })
      mockActionLogs.list.mockResolvedValue({
        items: [
          {
            id: 'action-revoked',
            commandId: 'cmd-revoked',
            actionLabel: 'Update interaction',
            actorUserId: 'user-2',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-revoked',
            createdAt: new Date('2024-06-17T12:00:00.000Z'),
            contextJson: null,
            snapshotBefore: {
              interaction: {
                id: 'interaction-revoked',
                entityId: 'person-1',
                interactionType: 'email',
                visibility: 'shared',
                authorUserId: 'user-2',
                title: 'Old shared subject',
                body: 'Old shared body',
              },
            },
            changesJson: { title: { from: 'Old shared subject', to: 'Newer shared subject' } },
          },
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
      expect(res.status).toBe(200)
      const csv = await res.text()
      expect(csv).not.toContain('Old shared subject')
      expect(csv).not.toContain('Newer shared subject')
      expect(find).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: { $in: ['interaction-revoked'] }, tenantId: 'tenant-1', organizationId: 'org-1' }),
        expect.anything(),
      )
    })

    it('keeps the revoked email visible to its own author in the export', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockLiveInteraction({
        id: 'interaction-revoked',
        visibility: 'private',
        authorUserId: 'user-2',
        channelId: null,
        entity: 'person-1',
      })
      mockActionLogs.list.mockResolvedValue({
        items: [
          {
            id: 'action-revoked',
            commandId: 'cmd-revoked',
            actionLabel: 'Update interaction',
            actorUserId: 'user-2',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-revoked',
            createdAt: new Date('2024-06-17T12:00:00.000Z'),
            contextJson: null,
            snapshotBefore: {
              interaction: {
                id: 'interaction-revoked',
                entityId: 'person-1',
                interactionType: 'email',
                visibility: 'shared',
                authorUserId: 'user-2',
                title: 'Old shared subject',
              },
            },
            changesJson: { title: { from: 'Old shared subject', to: 'Newer shared subject' } },
          },
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
      expect(res.status).toBe(200)
      const csv = await res.text()
      expect(csv).toContain('Old shared subject')
    })

    it.each(['user-1', 'user-2'])('hides unverified historical ownership from viewer %s when live authority is unavailable', async (viewerUserId) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: viewerUserId, tenantId: 'tenant-1', orgId: 'org-1' })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockLiveInteraction(null)
      mockActionLogs.list.mockResolvedValue({
        items: [
          {
            id: 'action-deleted',
            commandId: 'cmd-deleted',
            actionLabel: 'Update interaction',
            actorUserId: 'user-2',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-deleted',
            createdAt: new Date('2024-06-17T12:00:00.000Z'),
            contextJson: null,
            snapshotBefore: {
              interaction: {
                id: 'interaction-deleted',
                entityId: 'person-1',
                interactionType: 'email',
                visibility: 'shared',
                authorUserId: 'user-2',
                title: 'Deleted-interaction subject',
              },
            },
            changesJson: { title: { from: 'Deleted-interaction subject', to: 'Something newer' } },
          },
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
      expect(res.status).toBe(200)
      const csv = await res.text()
      expect(csv).not.toContain('Deleted-interaction subject')
      expect(csv).not.toContain('Something newer')
    })

    // Regression for @pkarw's review on #8978 (pullrequestreview-5909684050) —
    // the previous round's embedded-interaction coverage only exercised the
    // JSON list route; the CSV export has its own serialization path for
    // `customers.person`/`customers.company` snapshots and their
    // `changesJson.interactions.{from,to}` diffs and needs the same proof.
    it('hides an embedded Person-history email whose ownership transferred, in both the snapshot and the interaction-array diff', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      const find = jest.fn(async (_entityName: unknown, where: Record<string, unknown>) => {
        const idFilter = where?.id as { $in?: string[] } | undefined
        if (idFilter?.$in?.includes('embedded-1')) {
          return [{ id: 'embedded-1', visibility: 'private', authorUserId: 'user-3', channelId: null, entity: 'person-1' }]
        }
        if ('ownerUserId' in where) {
          // The only share grant on record covers the OLD (stored) author, user-2.
          return [{ id: 'share-1', ownerUserId: 'user-2', personEntity: { id: 'person-1' } }]
        }
        return []
      })
      ;(mockEm as Record<string, unknown>).find = find
      mockActionLogs.list.mockResolvedValue({
        items: [
          {
            id: 'action-person-update',
            commandId: 'cmd-person-update',
            actionLabel: 'Update person',
            actorUserId: 'user-2',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
            resourceKind: 'customers.person',
            resourceId: 'person-1',
            createdAt: new Date('2024-06-18T12:00:00.000Z'),
            contextJson: null,
            snapshotBefore: {
              entity: { id: 'person-1' },
              interactions: [
                { id: 'embedded-1', interactionType: 'email', authorUserId: 'user-2', title: 'Old secret subject', body: 'Old secret body' },
              ],
            },
            snapshotAfter: {
              entity: { id: 'person-1' },
              interactions: [
                { id: 'embedded-1', interactionType: 'email', authorUserId: 'user-2', title: 'New secret subject', body: 'New secret body' },
              ],
            },
            changesJson: {
              interactions: {
                from: [{ id: 'embedded-1', interactionType: 'email', authorUserId: 'user-2', title: 'Old secret subject' }],
                to: [{ id: 'embedded-1', interactionType: 'email', authorUserId: 'user-2', title: 'New secret subject' }],
              },
            },
          },
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
      expect(res.status).toBe(200)
      const csv = await res.text()
      expect(csv).not.toContain('Old secret subject')
      expect(csv).not.toContain('New secret subject')
      expect(csv).not.toContain('Old secret body')
      expect(csv).not.toContain('New secret body')
    })
  })

  // Regression for the follow-up security finding on #8978 — the CSV export only
  // stripped title/body, so a hidden private email's participant addresses and
  // linked-entity labels still rendered as "participants"/"linkedEntities" rows.
  it('strips private email participants/linkedEntities changes from the exported rows when the viewer is not the author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        {
          id: 'action-2',
          commandId: 'cmd-2',
          actionLabel: 'Update interaction',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'customers.interaction',
          resourceId: 'interaction-2',
          createdAt: new Date('2024-06-16T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-2',
              title: 'Old private subject',
              body: 'Old private body',
              participants: [{ userId: 'user-3', name: 'Third Party', email: 'third@example.com' }],
              linkedEntities: [{ id: 'deal-1', type: 'deal', label: 'Confidential Deal' }],
            },
          },
          changesJson: {
            participants: { from: [], to: [{ userId: 'user-3', name: 'Third Party', email: 'third@example.com' }] },
            linkedEntities: { from: [], to: [{ id: 'deal-1', type: 'deal', label: 'Confidential Deal' }] },
          },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).not.toContain('third@example.com')
    expect(csv).not.toContain('Confidential Deal')
  })

  // Regression for the maintainer review on #8978 — the custom-field diff a
  // command-bus update produces lands as a top-level `cf_<name>` key, not the
  // nested `custom` key the earlier fix cleared from the snapshot.
  it('strips a canonical cf_<name> custom-field diff from the exported rows when the viewer is not the author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        {
          id: 'action-3',
          commandId: 'cmd-3',
          actionLabel: 'Update interaction',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'customers.interaction',
          resourceId: 'interaction-3',
          createdAt: new Date('2024-06-17T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-2',
            },
          },
          changesJson: { cf_privateEmail: { from: 'old@example.test', to: 'new@example.test' } },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).not.toContain('old@example.test')
    expect(csv).not.toContain('new@example.test')
  })

  // Regression for the maintainer review on #8978 — exporting a non-email (call)
  // interaction's change history used to drop its real diff unconditionally.
  it('keeps the real changes diff for a non-email (call) interaction', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        {
          id: 'action-4',
          commandId: 'cmd-4',
          actionLabel: 'Update interaction',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'customers.interaction',
          resourceId: 'interaction-4',
          createdAt: new Date('2024-06-18T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'call',
              visibility: 'private',
              authorUserId: 'user-2',
            },
          },
          changesJson: { title: { from: 'Old call title', to: 'New call title' } },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).toContain('Old call title')
    expect(csv).toContain('New call title')
  })

  // Regression for the maintainer review on #8978 — this generic route must not
  // statically import CRM business logic (`packages/core/AGENTS.md` § Cross-Module
  // Coupling). When the `customers` module is disabled (its DI service is never
  // registered), the export must fail CLOSED for protected resource kinds —
  // disabling the module does not delete existing `action_logs` rows, so a stored
  // private email must never be disclosed just because its policy provider is
  // unavailable.
  it('suppresses protected entries when the customers module is disabled', async () => {
    customersModuleEnabled = false
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        {
          id: 'action-5',
          commandId: 'cmd-5',
          actionLabel: 'Update interaction',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'customers.interaction',
          resourceId: 'interaction-5',
          createdAt: new Date('2024-06-19T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-2',
              title: 'Private subject',
              body: 'Private body',
            },
          },
          changesJson: { title: { from: 'Old private subject', to: 'Private subject' } },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).not.toContain('Private subject')
    expect(csv).not.toContain('Private body')
  })

  it('keeps unrelated resource kinds usable in the export when the customers module is disabled', async () => {
    customersModuleEnabled = false
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        {
          id: 'action-6',
          commandId: 'cmd-6',
          actionLabel: 'Update product',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'product',
          resourceId: 'product-1',
          createdAt: new Date('2024-06-19T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: null,
          changesJson: { name: { from: 'Old Widget', to: 'New Widget' } },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).toContain('Old Widget')
    expect(csv).toContain('New Widget')
  })

  it('uses the canonical API-key subject for self-only exports', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    const keyId = '11111111-1111-4111-8111-111111111111'
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: `api_key:${keyId}`,
      keyId,
      isApiKey: true,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

    expect(res.status).toBe(200)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      actorSubject: `api_key:${keyId}`,
      actorUserId: undefined,
    }))
  })

  describe('registered action-log redactors', () => {
    const maskingRedactor = {
      redact: jest.fn(async (entries: Array<Record<string, unknown>>) => entries.map((entry) => ({
        ...entry,
        snapshotAfter: entry.snapshotAfter ? { price: '••••' } : entry.snapshotAfter,
        changesJson: { price: { from: '••••', to: '••••' } },
      }))),
    }

    async function arrangeRedactableEntry() {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [{
          id: 'action-r1',
          commandId: 'cmd-r1',
          actionLabel: 'Update product',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'product',
          resourceId: 'product-1',
          createdAt: new Date('2024-06-19T12:00:00.000Z'),
          contextJson: null,
          snapshotBefore: null,
          changesJson: { price: { from: 'SECRET-OLD-PRICE', to: 'SECRET-NEW-PRICE' } },
        }],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })
    }

    it('masks values with a registered redactor', async () => {
      await arrangeRedactableEntry()
      mockActionLogRedactors = [maskingRedactor]

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).not.toContain('SECRET-OLD-PRICE')
      expect(text).not.toContain('SECRET-NEW-PRICE')
      expect(text).toContain('••••')
      expect(maskingRedactor.redact).toHaveBeenCalledWith(
        [expect.objectContaining({ resourceKind: 'product' })],
        expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', viewerUserId: 'user-1' }),
      )
    })

    it('fails closed with a generic 500 when a redactor throws', async () => {
      await arrangeRedactableEntry()
      mockActionLogRedactors = [{ redact: jest.fn(async () => { throw new Error('provider down') }) }]

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(500)
      const text = await res.text()
      expect(text).not.toContain('SECRET-OLD-PRICE')
      expect(text).not.toContain('provider down')
      expect(JSON.parse(text)).toEqual({ error: expect.any(String), code: 'ACTION_LOG_REDACTION_FAILED' })
    })

    it('keeps the response unchanged without redactors', async () => {
      await arrangeRedactableEntry()

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(200)
      expect(await res.text()).toContain('SECRET-NEW-PRICE')
    })
  })

  describe('export audit evidence (Phase 4)', () => {
    const makeTelemetryRuntime = (reportError: jest.Mock): TelemetryRuntime => ({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError,
      shutdown: async () => {},
    })

    afterEach(() => {
      resetTelemetryRuntime()
    })

    it('records one value-free data.export entry with actor, effective org scope, and rowCount', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [{
          id: 'action-exp-1',
          commandId: 'customers.people.update',
          actionLabel: 'Update person',
          actorUserId: 'user-2',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          resourceKind: 'customers.person',
          resourceId: 'person-1',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          contextJson: null,
          snapshotBefore: null,
          changesJson: {
            email: { from: 'old@example.test', to: 'new@example.test' },
            name: { from: 'Old Name', to: 'New Name' },
          },
        }],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(200)
      expect(mockActionLogs.log).toHaveBeenCalledTimes(1)
      const entry = mockActionLogs.log.mock.calls[0][0]
      expect(entry).toEqual({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        actorUserId: 'user-1',
        commandId: DATA_EXPORT_COMMAND_ID,
        actionLabel: DATA_EXPORT_ACTION_LABEL_FALLBACK,
        resourceKind: 'audit_logs:action_log',
        context: {
          format: 'csv',
          scope: 'full',
          rowCount: 2,
          filtered: false,
        },
      })
      const serialized = JSON.stringify(entry)
      expect(serialized).not.toContain('old@example.test')
      expect(serialized).not.toContain('new@example.test')
      expect(serialized).not.toContain('Old Name')
      expect(serialized).not.toContain('changelog-export')
      expect(entry).not.toHaveProperty('resourceId')
    })

    it('records filtered=true and null effective org scope without leaking filter values', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: { selectedId: null, filterIds: null, allowedIds: null },
      })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })

      const res = await GET(makeRequest(
        'http://localhost/api/audit_logs/audit-logs/actions/export?resourceKind=customers.person&resourceId=11111111-1111-4111-8111-111111111111&actionType=edit',
      ))

      expect(res.status).toBe(200)
      expect(mockActionLogs.log).toHaveBeenCalledTimes(1)
      const entry = mockActionLogs.log.mock.calls[0][0]
      expect(entry.organizationId).toBeNull()
      expect(entry.context).toEqual({
        format: 'csv',
        scope: 'full',
        rowCount: 0,
        filtered: true,
      })
      expect(JSON.stringify(entry)).not.toContain('customers.person')
      expect(JSON.stringify(entry)).not.toContain('11111111-1111-4111-8111-111111111111')
    })

    it('preserves the CSV response and reports via reportError when actionLogService.log fails', async () => {
      const reportError = jest.fn()
      registerTelemetryRuntime(makeTelemetryRuntime(reportError))
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })
      const logFailure = new Error('action_logs write failed')
      mockActionLogs.log.mockRejectedValueOnce(logFailure)

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/csv')
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(logFailure, expect.objectContaining({
        module: 'shared',
        code: 'shared.data_export_audit_log_failed',
      }))
    })

    it('skips export audit write without error when actionLogService is not registered', async () => {
      actionLogRegistrationVisible = false
      const reportError = jest.fn()
      registerTelemetryRuntime(makeTelemetryRuntime(reportError))
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(200)
      expect(mockActionLogs.log).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalled()
    })

    it('does not record an export entry when the export fails authorization or redaction', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: null,
        orgId: null,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))

      expect(res.status).toBe(403)
      expect(mockActionLogs.log).not.toHaveBeenCalled()
    })
  })

  it('localizes system action labels into the viewer locale in CSV exports (#11909)', async () => {
    const {
      invalidateDictionaryCache,
      registerAppDictionaryLoader,
    } = await import('@open-mercato/shared/lib/i18n/server')
    const prevForceLocale = process.env.OM_FORCE_LOCALE
    try {
      registerAppDictionaryLoader(async (locale) => {
        if (locale === 'en') {
          return {
            'audit_logs.actions.dataExport': 'Data export',
          }
        }
        if (locale === 'pl') {
          return {
            'audit_logs.actions.dataExport': 'Eksport danych',
          }
        }
        return {}
      })
      process.env.OM_FORCE_LOCALE = 'pl'

      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({ actors: {}, tenants: {}, organizations: {} })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [
          {
            id: 'log-export-1',
            createdAt: new Date('2026-01-04T00:00:00.000Z'),
            actorUserId: null,
            actionLabel: 'Data export',
            commandId: 'data.export',
          },
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions/export'))
      expect(res.status).toBe(200)
      const csv = await res.text()
      expect(csv).toContain('Eksport danych')
      expect(csv).not.toContain('Data export')
    } finally {
      if (prevForceLocale === undefined) delete process.env.OM_FORCE_LOCALE
      else process.env.OM_FORCE_LOCALE = prevForceLocale
      registerAppDictionaryLoader(async () => ({}))
      invalidateDictionaryCache()
    }
  })
})

describeReadScopeCharacterization({
  label: 'GET /api/audit_logs/audit-logs/actions/export',
  handler: GET,
  kind: 'actions',
  path: 'actions/export',
  service: mockActionLogs,
  rbac: mockRbac,
  setAuth: (auth) => {
    ;(getAuthFromRequestMock as jest.Mock).mockResolvedValue(auth)
  },
  setFeatureContext: (context) => {
    ;(resolveFeatureCheckContextMock as jest.Mock).mockResolvedValue(context)
  },
  listSchema: actionLogListSchema,
  respondsWithCsv: true,
})

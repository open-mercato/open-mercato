/** @jest-environment node */
import { getAuthFromRequest as getAuthFromRequestMock } from '@open-mercato/shared/lib/auth/server'
import { resolveFeatureCheckContext as resolveFeatureCheckContextMock } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { describeReadScopeCharacterization } from './readScopeCharacterization'
import { GET } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/route'
import { actionLogListSchema } from '@open-mercato/core/modules/audit_logs/data/validators'
import {
  loadCustomerAuditRedactionContext,
  redactCustomerAuditEntry,
} from '@open-mercato/core/modules/customers/lib/auditRedaction'

import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import type { ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'

const mockRbac = {
  userHasAllFeatures: jest.fn(),
  getGrantedFeatures: jest.fn(),
  resolveFeatureOrganizationAccess: jest.fn(),
  loadAcl: jest.fn(),
}
const mockActionLogs = { list: jest.fn() }
const mockEm: Record<string, unknown> = {}
// Mirrors the real DI registration in `customers/di.ts` against the generic
// `actionLogRedactionProvider` extension point (see
// `audit_logs/lib/actionLogRedaction.ts`) — a missing token simulates the
// customers module being disabled (see the "customers module disabled" tests
// below).
const mockActionLogRedactionProvider = {
  loadContext: loadCustomerAuditRedactionContext,
  redactEntry: redactCustomerAuditEntry,
}
// Toggled by the "customers module disabled" tests — mirrors Awilix throwing on
// an unregistered token, which is exactly what `tryResolve` guards against.
let customersModuleEnabled = true
let mockActionLogRedactors: unknown = null

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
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

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope')
  return {
    ...actual,
    resolveFeatureCheckContext: jest.fn(),
  }
})

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogDisplayMaps: jest.fn(),
}))

function makeRequest(url: string) {
  return new Request(url, { method: 'GET' })
}

const baseDate = new Date('2024-06-15T12:00:00.000Z')

function makeActionLogEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'action-1',
    commandId: 'cmd-1',
    actionLabel: 'Create Product',
    executionState: 'done',
    actorUserId: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    resourceKind: 'product',
    resourceId: 'prod-1',
    parentResourceKind: null,
    parentResourceId: null,
    undoToken: 'undo-token-1',
    createdAt: baseDate,
    updatedAt: baseDate,
    snapshotBefore: null,
    snapshotAfter: { name: 'Widget' },
    changesJson: { name: [null, 'Widget'] },
    contextJson: null,
    ...overrides,
  }
}

describe('GET /api/audit_logs/audit-logs/actions', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: true, filterOrganizationIds: () => [] })
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: null })
    customersModuleEnabled = true
    mockActionLogRedactors = null
    delete (mockEm as Record<string, unknown>).find
    delete (mockEm as Record<string, unknown>).findOne
    delete (mockEm as Record<string, unknown>).fork
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-1',
      scope: { allowedIds: null },
    })
    const { loadAuditLogDisplayMaps } = await import('@open-mercato/core/modules/audit_logs/api/audit-logs/display')
    ;(loadAuditLogDisplayMaps as jest.Mock).mockResolvedValue({
      actors: { 'action-1': 'Alice' },
      tenants: { 'tenant-1': 'Tenant' },
      organizations: { 'org-1': 'Org' },
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockActionLogs.list.mockResolvedValue({
      items: [makeActionLogEntry()],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(401)
  })

  it('returns paginated response with default page=1 pageSize=50', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()

    expect(data.page).toBe(1)
    expect(data.pageSize).toBe(50)
    expect(data.total).toBe(1)
    expect(data.totalPages).toBe(1)
    expect(data.items).toHaveLength(1)
    expect(data.items[0].actorUserName).toBe('Alice')
    expect(data.items[0].tenantName).toBe('Tenant')
    expect(data.items[0].organizationName).toBe('Org')
    expect(data.canViewTenant).toBe(false)

    const listQuery = mockActionLogs.list.mock.calls[0][0]
    expect(listQuery.page).toBeUndefined()
    expect(listQuery.pageSize).toBeUndefined()
    expect(listQuery.limit).toBeUndefined()
    expect(listQuery.offset).toBeUndefined()
  })

  it('keeps CrudForm sink snapshots private while returning the rest of the action context', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const snapshot = {
      protocol: 'crud-form-section-sink/v1',
      before: { supplierReference: 'previous-reference' },
      after: { supplierReference: 'new-reference' },
    }
    const contextJson = {
      source: 'ui',
      extensions: {
        example: { brand: snapshot, legacy: { displayLabel: 'Public activity' } },
        erp: { supplier: snapshot },
      },
    }
    mockActionLogs.list.mockResolvedValue({
      items: [makeActionLogEntry({ resourceKind: 'example.todo', contextJson })],
      total: 1, page: 1, pageSize: 50, totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].context).toEqual({
      source: 'ui', extensions: { example: { legacy: { displayLabel: 'Public activity' } } },
    })
    expect(contextJson.extensions.example.brand).toBe(snapshot)
    expect(contextJson.extensions.erp.supplier).toBe(snapshot)
  })

  it('keeps the in-flight redo state out of the public action log response', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    mockActionLogs.list.mockResolvedValue({
      items: [makeActionLogEntry({ executionState: 'redoing', undoToken: null })],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ items: [{ executionState: 'redone', undoToken: null }] })
  })

  // Regression for issue #8887 — the route used to serialize decrypted CRM
  // interaction snapshots verbatim, exposing private email subjects/bodies to
  // any viewer with audit_logs.view_tenant regardless of CRM ownership.
  it('redacts private email title/body from a customers.interaction entry when the viewer is not the author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        makeActionLogEntry({
          resourceKind: 'customers.interaction',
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
          snapshotAfter: null,
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].snapshotBefore.interaction.title).toBeNull()
    expect(data.items[0].snapshotBefore.interaction.body).toBeNull()
  })

  it('leaves private email title/body visible to its own author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    ;(mockEm as Record<string, unknown>).find = jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) =>
      where.id?.$in?.includes('verified-interaction')
        ? [{ id: 'verified-interaction', visibility: 'private', authorUserId: 'user-1', channelId: null, entity: 'person-1' }]
        : [],
    )
    mockActionLogs.list.mockResolvedValue({
      items: [
        makeActionLogEntry({
          resourceKind: 'customers.interaction',
          resourceId: 'verified-interaction',
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-1',
              title: 'Private subject',
              body: 'Private body',
            },
          },
          snapshotAfter: null,
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].snapshotBefore.interaction.title).toBe('Private subject')
    expect(data.items[0].snapshotBefore.interaction.body).toBe('Private body')
  })

  // Regression for the follow-up security finding on #8978 — the route only
  // redacted title/body, so a hidden private email's participants (addresses)
  // and linkedEntities still leaked to a viewer without live CRM access.
  it('redacts private email participants/linkedEntities from a customers.interaction entry when the viewer is not the author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        makeActionLogEntry({
          resourceKind: 'customers.interaction',
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-2',
              title: 'Private subject',
              body: 'Private body',
              participants: [{ userId: 'user-3', name: 'Third Party', email: 'third@example.com' }],
              linkedEntities: [{ id: 'deal-1', type: 'deal', label: 'Confidential Deal' }],
            },
          },
          snapshotAfter: null,
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].snapshotBefore.interaction.participants).toBeNull()
    expect(data.items[0].snapshotBefore.interaction.linkedEntities).toBeNull()
  })

  it('leaves private email participants/linkedEntities visible to its own author', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    ;(mockEm as Record<string, unknown>).find = jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) =>
      where.id?.$in?.includes('verified-interaction')
        ? [{ id: 'verified-interaction', visibility: 'private', authorUserId: 'user-1', channelId: null, entity: 'person-1' }]
        : [],
    )
    mockActionLogs.list.mockResolvedValue({
      items: [
        makeActionLogEntry({
          resourceKind: 'customers.interaction',
          resourceId: 'verified-interaction',
          snapshotBefore: {
            interaction: {
              entityId: 'person-1',
              interactionType: 'email',
              visibility: 'private',
              authorUserId: 'user-1',
              title: 'Private subject',
              body: 'Private body',
              participants: [{ userId: 'user-3', name: 'Third Party', email: 'third@example.com' }],
              linkedEntities: [{ id: 'deal-1', type: 'deal', label: 'Confidential Deal' }],
            },
          },
          snapshotAfter: null,
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].snapshotBefore.interaction.participants).toEqual([
      { userId: 'user-3', name: 'Third Party', email: 'third@example.com' },
    ])
    expect(data.items[0].snapshotBefore.interaction.linkedEntities).toEqual([
      { id: 'deal-1', type: 'deal', label: 'Confidential Deal' },
    ])
  })

  // Regression for @pkarw's review on #8978 (pullrequestreview-5909076861,
  // pullrequestreview-5909263810) — a stored `customers.interaction` snapshot's
  // own `visibility` describes the state AT THE TIME that audit entry was
  // recorded, which a later shared→private revocation can make stale. These
  // exercise the full response boundary (not just the helper) so a broken
  // `ActionLog.resourceId` → provider → JSON wiring would be caught here too.
  describe('live-authority revocation at the response boundary', () => {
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
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      const find = mockLiveInteraction({
        id: 'interaction-1',
        visibility: 'private',
        authorUserId: 'user-2',
        channelId: null,
        entity: 'person-1',
      })
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-1',
            snapshotBefore: {
              interaction: {
                id: 'interaction-1',
                entityId: 'person-1',
                interactionType: 'email',
                visibility: 'shared',
                authorUserId: 'user-2',
                title: 'Old shared subject',
                body: 'Old shared body',
              },
            },
            snapshotAfter: null,
          }),
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items[0].snapshotBefore.interaction.title).toBeNull()
      expect(data.items[0].snapshotBefore.interaction.body).toBeNull()
      // The batch query must be scoped to the caller's own tenant/organization.
      expect(find).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: { $in: ['interaction-1'] }, tenantId: 'tenant-1', organizationId: 'org-1' }),
        expect.anything(),
      )
    })

    it('keeps the revoked email visible to its own author', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-2', tenantId: 'tenant-1', orgId: 'org-1' })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockLiveInteraction({
        id: 'interaction-1',
        visibility: 'private',
        authorUserId: 'user-2',
        channelId: null,
        entity: 'person-1',
      })
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-1',
            snapshotBefore: {
              interaction: {
                id: 'interaction-1',
                entityId: 'person-1',
                interactionType: 'email',
                visibility: 'shared',
                authorUserId: 'user-2',
                title: 'Old shared subject',
              },
            },
            snapshotAfter: null,
          }),
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      const data = await res.json()
      expect(data.items[0].snapshotBefore.interaction.title).toBe('Old shared subject')
    })

    it.each(['user-1', 'user-2'])('hides unverified historical ownership from viewer %s when live authority is unavailable', async (viewerUserId) => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: viewerUserId, tenantId: 'tenant-1', orgId: 'org-1' })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockLiveInteraction(null)
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-deleted',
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
            snapshotAfter: null,
          }),
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      const data = await res.json()
      expect(data.items[0].snapshotBefore.interaction.title).toBeNull()
    })

    it('does not widen access with a conversation-share grant for the historical (no-longer-current) parent after the interaction moved', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      // The interaction now lives under person-2, but the grant was only ever
      // made for the OLD parent, person-1.
      const find = jest.fn(async (_entityName: unknown, where: Record<string, unknown>) => {
        const idFilter = where?.id as { $in?: string[] } | undefined
        if (idFilter?.$in?.includes('interaction-1')) {
          return [{ id: 'interaction-1', visibility: 'private', authorUserId: 'user-2', channelId: null, entity: 'person-2' }]
        }
        if ('ownerUserId' in where) {
          return [{ id: 'share-1', ownerUserId: 'user-2', personEntity: { id: 'person-1' } }]
        }
        return []
      })
      ;(mockEm as Record<string, unknown>).find = find
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            resourceKind: 'customers.interaction',
            resourceId: 'interaction-1',
            snapshotBefore: {
              interaction: {
                id: 'interaction-1',
                entityId: 'person-1',
                interactionType: 'email',
                visibility: 'shared',
                authorUserId: 'user-2',
                title: 'Moved interaction subject',
              },
            },
            snapshotAfter: null,
          }),
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      const data = await res.json()
      expect(data.items[0].snapshotBefore.interaction.title).toBeNull()
    })

    // Regression for @pkarw's review on #8978 (pullrequestreview-5909526934) —
    // an embedded Person-history interaction whose ownership transferred to a
    // different user. A grant for the OLD (stored) author must not authorize
    // it; only a grant for the CURRENT (live) author may.
    it('does not authorize embedded Person history using a grant for the author it had before an ownership transfer', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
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
          makeActionLogEntry({
            resourceKind: 'customers.person',
            resourceId: 'person-1',
            snapshotBefore: {
              entity: { id: 'person-1' },
              interactions: [
                { id: 'embedded-1', interactionType: 'email', authorUserId: 'user-2', title: 'Secret subject', body: 'Secret body' },
              ],
            },
            snapshotAfter: null,
          }),
        ],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items[0].snapshotBefore.interactions[0].title).toBeNull()
      expect(find).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: { $in: ['embedded-1'] }, tenantId: 'tenant-1', organizationId: 'org-1' }),
        expect.anything(),
      )
    })
  })

  // Regression for the maintainer review on #8978 — this generic route must not
  // statically import CRM business logic (`packages/core/AGENTS.md` § Cross-Module
  // Coupling). When the `customers` module is disabled (its DI service is never
  // registered), the route must fail CLOSED for protected resource kinds — disabling
  // the module does not delete existing `action_logs` rows, so a stored private
  // email must never be disclosed just because its policy provider is unavailable.
  it('suppresses protected entries when the customers module is disabled', async () => {
    customersModuleEnabled = false
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [
        makeActionLogEntry({
          resourceKind: 'customers.interaction',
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
          snapshotAfter: null,
          changesJson: { title: { from: 'Old private subject', to: 'Private subject' } },
        }),
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].snapshotBefore).toBeNull()
    expect(data.items[0].snapshotAfter).toBeNull()
    expect(data.items[0].changes).toBeNull()
    expect(JSON.stringify(data)).not.toContain('Private subject')
    expect(JSON.stringify(data)).not.toContain('Private body')
  })

  it('keeps unrelated resource kinds usable when the customers module is disabled', async () => {
    customersModuleEnabled = false
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.list.mockResolvedValue({
      items: [makeActionLogEntry()],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0].snapshotAfter).toEqual({ name: 'Widget' })
  })

  it('passes page and pageSize to service', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    mockActionLogs.list.mockResolvedValue({
      items: [],
      total: 120,
      page: 3,
      pageSize: 25,
      totalPages: 5,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions?page=3&pageSize=25'))
    expect(res.status).toBe(200)
    const data = await res.json()

    expect(data.page).toBe(3)
    expect(data.pageSize).toBe(25)
    expect(data.total).toBe(120)
    expect(data.totalPages).toBe(5)

    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      page: 3,
      pageSize: 25,
    }))
    const listQuery = mockActionLogs.list.mock.calls[0][0]
    expect(listQuery.limit).toBeUndefined()
    expect(listQuery.offset).toBeUndefined()
  })

  it('passes legacy limit and offset to service without inventing a page', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions?limit=20&offset=40'))
    expect(res.status).toBe(200)

    const listQuery = mockActionLogs.list.mock.calls[0][0]
    expect(listQuery.limit).toBe(20)
    expect(listQuery.offset).toBe(40)
    expect(listQuery.page).toBeUndefined()
    expect(listQuery.pageSize).toBeUndefined()
  })

  it('clamps pageSize to max 200', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions?pageSize=999'))
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      pageSize: 200,
    }))
  })

  it('scopes to actor when canViewTenant is false', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)

    await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      actorSubject: 'user-1',
      actorUserId: undefined,
    }))
  })

  it('scopes API-key self views to the canonical subject', async () => {
    const keyId = '11111111-1111-4111-8111-111111111111'
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: `api_key:${keyId}`,
      keyId,
      isApiKey: true,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)

    const response = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

    expect(response.status).toBe(200)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      actorSubject: `api_key:${keyId}`,
      actorUserId: undefined,
    }))
  })

  it('widens scope when canViewTenant is true', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.canViewTenant).toBe(true)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: undefined,
    }))
  })

  it('passes undoableOnly filter', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions?undoableOnly=true'))
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      undoableOnly: true,
    }))
  })

  it('passes the ids filter through while keeping the self-only actor scope', async () => {
    const logId = '55555555-5555-4555-8555-555555555555'
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(false)

    await GET(makeRequest(`http://localhost/api/audit_logs/audit-logs/actions?ids=${logId},not-a-uuid`))
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({
      ids: [logId],
      actorSubject: 'user-1',
    }))
  })

  it('sends no ids filter when the ids param is absent', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })

    await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(mockActionLogs.list.mock.calls[0][0].ids).toBeUndefined()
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

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions?actorUserId=not-a-uuid'))
    expect(res.status).toBe(400)
    const data = await res.json()
    expect(data.error).toBe('Validation failed')
  })

  // Regression for issue #3817 — a caller with no resolved tenant (unscoped API key or
  // tenant-less global account) holding `audit_logs.view_tenant` used to drop the tenant,
  // organization and actor predicates at once and read every tenant's action logs.
  //
  // Null, omitted and empty-string tenant are all exercised: `.ai/lessons.md` (2026-07-11)
  // records that covering only explicit null misses the omitted-scope path.
  const tenantlessAuthContexts: Array<[string, Record<string, unknown>]> = [
    ['explicit null tenantId', { sub: 'user-1', tenantId: null, orgId: null }],
    ['omitted tenantId', { sub: 'user-1', orgId: null }],
    ['empty-string tenantId', { sub: 'user-1', tenantId: '', orgId: null }],
  ]

  describe.each(tenantlessAuthContexts)('tenant-less non-superadmin caller (%s)', (_label, authContext) => {
    it('is rejected with 403 before the action-log service is reached', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue(authContext)
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

      expect(res.status).toBe(403)
      expect(mockActionLogs.list).not.toHaveBeenCalled()
    })
  })

  // An `audit_logs.view_tenant` holder whose organization visibility list is explicitly empty
  // resolves to no default organization, which used to drop the organization predicate and
  // read every organization's action logs in the tenant. Deny it the way undo/redo do.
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

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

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

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

      expect(res.status).toBe(200)
      expect(mockActionLogs.list).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1', organizationId: undefined, actorSubject: undefined }),
      )
    })
  })

  it('preserves the intentional cross-tenant read for a tenant-less superadmin', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
      isSuperAdmin: true,
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

    expect(res.status).toBe(200)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: undefined }))
  })

  it('leaves a tenant-scoped caller tenant-filtered as before', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

    expect(res.status).toBe(200)
    expect(mockActionLogs.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }))
  })

  describe('response enrichers', () => {
    const targeted: ResponseEnricher = {
      id: 'test.audit-flag',
      targetEntity: 'audit_logs.action_log',
      features: ['test.view'],
      async enrichOne(record) {
        return { ...record, _test: { seen: true } }
      },
      async enrichMany(records) {
        return records.map((record) => ({ ...record, _test: { seen: true } }))
      },
    }
    const wildcard: ResponseEnricher = {
      id: 'test.wildcard',
      targetEntity: '*',
      async enrichOne(record) {
        return { ...record, _wildcard: true }
      },
      async enrichMany(records) {
        return records.map((record) => ({ ...record, _wildcard: true }))
      },
    }

    beforeEach(async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    })

    afterEach(() => {
      registerResponseEnrichers([])
    })

    it('runs enrichers that target audit action rows for a caller holding their features, and skips wildcard ones', async () => {
      registerResponseEnrichers([{ moduleId: 'test', enrichers: [targeted, wildcard] }])
      mockRbac.getGrantedFeatures.mockResolvedValue(['test.view'])

      const data = await (await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))).json()

      expect(data.items[0]._test).toEqual({ seen: true })
      expect(data.items[0]).not.toHaveProperty('_wildcard')
      expect(mockRbac.getGrantedFeatures).toHaveBeenCalledWith('user-1', { tenantId: 'tenant-1', organizationId: 'org-1' })
    })

    it('skips a targeted enricher when the caller lacks its features', async () => {
      registerResponseEnrichers([{ moduleId: 'test', enrichers: [targeted] }])
      mockRbac.getGrantedFeatures.mockResolvedValue([])

      const data = await (await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))).json()

      expect(data.items[0]).not.toHaveProperty('_test')
    })

    it('does not resolve caller features when no enricher targets audit action rows', async () => {
      registerResponseEnrichers([{ moduleId: 'test', enrichers: [wildcard] }])

      const data = await (await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))).json()

      expect(data.items[0]).not.toHaveProperty('_wildcard')
      expect(mockRbac.getGrantedFeatures).not.toHaveBeenCalled()
    })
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
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      mockActionLogs.list.mockResolvedValue({
        items: [makeActionLogEntry({
          snapshotAfter: { price: 'SECRET-NEW-PRICE' },
          changesJson: { price: { from: 'SECRET-OLD-PRICE', to: 'SECRET-NEW-PRICE' } },
        })],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })
    }

    it('masks values with a registered redactor', async () => {
      await arrangeRedactableEntry()
      mockActionLogRedactors = [maskingRedactor]

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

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

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

      expect(res.status).toBe(500)
      const text = await res.text()
      expect(text).not.toContain('SECRET-OLD-PRICE')
      expect(text).not.toContain('provider down')
      expect(JSON.parse(text)).toEqual({ error: expect.any(String), code: 'ACTION_LOG_REDACTION_FAILED' })
    })

    it('keeps the response unchanged without redactors', async () => {
      await arrangeRedactableEntry()

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))

      expect(res.status).toBe(200)
      expect(await res.text()).toContain('SECRET-NEW-PRICE')
    })
  })

  it('serializes strippedAt as ISO string when present and null when absent', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const strippedAt = new Date('2026-12-10T15:30:00.000Z')
    mockActionLogs.list.mockResolvedValue({
      items: [
        makeActionLogEntry({ id: 'action-stripped', undoToken: null, strippedAt }),
        makeActionLogEntry({ id: 'action-active', strippedAt: null }),
      ],
      total: 2,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.items[0]).toMatchObject({
      id: 'action-stripped',
      undoToken: null,
      strippedAt: strippedAt.toISOString(),
    })
    expect(data.items[1]).toMatchObject({
      id: 'action-active',
      strippedAt: null,
    })
  })

  it('localizes stored actionLabel values into the viewer locale (#11909)', async () => {
    const {
      invalidateDictionaryCache,
      registerAppDictionaryLoader,
    } = await import('@open-mercato/shared/lib/i18n/server')
    const prevForceLocale = process.env.OM_FORCE_LOCALE
    try {
      registerAppDictionaryLoader(async (locale) => {
        if (locale === 'en') {
          return {
            'catalog.audit.products.update': 'Update product',
            'audit_logs.actions.dataExport': 'Data export',
            'workflows.tasks.complete': 'Complete task',
          }
        }
        if (locale === 'pl') {
          return {
            'catalog.audit.products.update': 'Zaktualizuj produkt',
            'audit_logs.actions.dataExport': 'Eksport danych',
            'workflows.tasks.complete': 'Zakończ zadanie',
          }
        }
        return {}
      })
      process.env.OM_FORCE_LOCALE = 'pl'

      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            id: 'action-en-written',
            commandId: 'catalog.products.update',
            actionLabel: 'Update product',
          }),
          makeActionLogEntry({
            id: 'action-export-en',
            commandId: 'data.export',
            actionLabel: 'Data export',
          }),
          makeActionLogEntry({
            id: 'action-key-stored',
            commandId: 'workflows.tasks.complete',
            actionLabel: 'workflows.tasks.complete',
          }),
        ],
        total: 3,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items.map((item: { actionLabel: string | null }) => item.actionLabel)).toEqual([
        'Zaktualizuj produkt',
        'Eksport danych',
        'Zakończ zadanie',
      ])
    } finally {
      if (prevForceLocale === undefined) delete process.env.OM_FORCE_LOCALE
      else process.env.OM_FORCE_LOCALE = prevForceLocale
      registerAppDictionaryLoader(async () => ({}))
      invalidateDictionaryCache()
    }
  })

  describe('server-computed canUndo and canRedo', () => {
    const registeredIds: string[] = []

    async function registerTestCommand(handler: {
      id: string
      replayAuthorization?: Record<string, unknown>
      authorizeReplay?: jest.Mock
    }) {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      commandRegistry.register({
        id: handler.id,
        execute: async () => undefined,
        undo: async () => undefined,
        ...(handler.replayAuthorization ? { replayAuthorization: handler.replayAuthorization as never } : {}),
        ...(handler.authorizeReplay ? { authorizeReplay: handler.authorizeReplay } : {}),
      })
      registeredIds.push(handler.id)
    }

    afterEach(async () => {
      const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
      for (const id of registeredIds.splice(0, registeredIds.length)) {
        commandRegistry.unregister(id)
      }
      delete mockEm.findOne
      delete mockEm.fork
    })

    it('computes canUndo true when command feature is granted and false when revoked', async () => {
      const commandId = 'test.actions.declarative_undo'
      await registerTestCommand({
        id: commandId,
        replayAuthorization: { features: ['catalog.products.manage'] },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockActionLogs.list.mockResolvedValue({
        items: [makeActionLogEntry({ id: 'a-1', commandId })],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      // Granted: audit_logs.undo_self + catalog.products.manage
      mockRbac.userHasAllFeatures.mockImplementation(async (_sub: string, features: string[]) => (
        features.every((f) => ['audit_logs.undo_self', 'catalog.products.manage'].includes(f))
      ))
      let res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      let data = await res.json()
      expect(data.items[0].canUndo).toBe(true)
      expect(data.items[0].canRedo).toBe(false)

      // Revoked target feature -> canUndo false
      mockRbac.userHasAllFeatures.mockImplementation(async (_sub: string, features: string[]) => (
        features.every((f) => f === 'audit_logs.undo_self')
      ))
      res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      data = await res.json()
      expect(data.items[0].canUndo).toBe(false)
      expect(data.items[0].canRedo).toBe(false)
    })

    it('selects latest undone by highest updatedAt (not list order) for canRedo', async () => {
      const commandId = 'test.actions.redo_updated_at'
      await registerTestCommand({
        id: commandId,
        replayAuthorization: { features: ['catalog.products.manage'] },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      // First item in list has an OLDER updatedAt than the second item!
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            id: 'undone-older-in-time-first-in-list',
            commandId,
            executionState: 'undone',
            undoToken: null,
            updatedAt: new Date('2026-12-01T10:00:00.000Z'),
          }),
          makeActionLogEntry({
            id: 'undone-newer-in-time-second-in-list',
            commandId,
            executionState: 'undone',
            undoToken: null,
            updatedAt: new Date('2026-12-01T12:00:00.000Z'),
          }),
        ],
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items[0]).toMatchObject({ id: 'undone-older-in-time-first-in-list', canUndo: false, canRedo: false })
      expect(data.items[1]).toMatchObject({ id: 'undone-newer-in-time-second-in-list', canUndo: false, canRedo: true })
    })

    it('evaluates raw entries for post-redaction IDs without leaking redacted fields and skips dropped rows', async () => {
      const commandId = 'test.actions.raw_vs_redacted'
      const seenSnapshots: unknown[] = []
      await registerTestCommand({
        id: commandId,
        replayAuthorization: {
          features: ['catalog.products.manage'],
          canReplay: async ({ logEntry }: { logEntry: { snapshotAfter?: unknown } }) => {
            seenSnapshots.push(logEntry.snapshotAfter)
            return (logEntry.snapshotAfter as { secretMarker?: string } | null)?.secretMarker === 'RAW-SECRET'
          },
        },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogRedactors = [{
        redact: jest.fn(async (entries: Array<Record<string, unknown>>) => entries
          .filter((entry) => entry.id !== 'dropped-entry')
          .map((entry) => ({
            ...entry,
            snapshotAfter: { secretMarker: '••••' },
          }))),
      }]
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            id: 'kept-entry',
            commandId,
            resourceId: 'prod-1',
            snapshotAfter: { secretMarker: 'RAW-SECRET' },
          }),
          makeActionLogEntry({
            id: 'dropped-entry',
            commandId,
            resourceId: 'prod-2',
            snapshotAfter: { secretMarker: 'DROPPED-SECRET' },
          }),
        ],
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).not.toContain('RAW-SECRET')
      expect(text).not.toContain('DROPPED-SECRET')
      const data = JSON.parse(text)
      expect(data.items).toHaveLength(1)
      expect(data.items[0]).toMatchObject({ id: 'kept-entry', canUndo: true, snapshotAfter: { secretMarker: '••••' } })
      // Dropped row was never evaluated; kept row saw raw snapshotAfter
      expect(seenSnapshots).toEqual([{ secretMarker: 'RAW-SECRET' }])
    })

    it('bounds RBAC calls via per-request memoization, skips non-latest/stripped rows, and never calls createRequestContainer or em.fork in loops', async () => {
      const commandId = 'test.actions.memoized_bounds'
      const canReplaySpy = jest.fn(async () => true)
      await registerTestCommand({
        id: commandId,
        replayAuthorization: {
          features: ['catalog.products.manage'],
          canReplay: canReplaySpy,
        },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      const forkSpy = jest.fn()
      mockEm.fork = forkSpy

      // 5 distinct resources x 4 entries each = 20 rows (1 latest done + 2 older done + 1 stripped done per resource)
      const entries = []
      for (let r = 1; r <= 5; r += 1) {
        entries.push(
          makeActionLogEntry({ id: `r${r}-stripped`, commandId, resourceId: `prod-${r}`, undoToken: null, strippedAt: new Date('2026-12-01T14:00:00.000Z') }),
          makeActionLogEntry({ id: `r${r}-latest`, commandId, resourceId: `prod-${r}`, undoToken: `tok-${r}-latest` }),
          makeActionLogEntry({ id: `r${r}-old-1`, commandId, resourceId: `prod-${r}`, undoToken: `tok-${r}-old-1` }),
          makeActionLogEntry({ id: `r${r}-old-2`, commandId, resourceId: `prod-${r}`, undoToken: `tok-${r}-old-2` }),
        )
      }
      mockActionLogs.list.mockResolvedValue({
        items: entries,
        total: entries.length,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()

      // Only the 5 latest rows are true; all 15 older/stripped rows are false with 0 queries
      for (let r = 1; r <= 5; r += 1) {
        expect(data.items.find((i: { id: string }) => i.id === `r${r}-latest`).canUndo).toBe(true)
        expect(data.items.find((i: { id: string }) => i.id === `r${r}-stripped`).canUndo).toBe(false)
        expect(data.items.find((i: { id: string }) => i.id === `r${r}-old-1`).canUndo).toBe(false)
        expect(data.items.find((i: { id: string }) => i.id === `r${r}-old-2`).canUndo).toBe(false)
      }
      expect(canReplaySpy).toHaveBeenCalledTimes(5)
      // RBAC feature checks are O(distinct feature sets): view_tenant + undo_self + undo_tenant + catalog.products.manage = 4 calls total for 20 rows!
      expect(mockRbac.userHasAllFeatures.mock.calls.length).toBeLessThanOrEqual(4)
      expect(createRequestContainer).toHaveBeenCalledTimes(1)
      expect(forkSpy).not.toHaveBeenCalled()
    })

    it('uses owner/target-kind canReplay and never invokes handler.authorizeReplay during GET /actions', async () => {
      const authorizeReplaySpy = jest.fn(async () => {
        throw new Error('authorizeReplay must never run during GET /actions')
      })
      const commandId = 'test.actions.owner_can_replay'
      await registerTestCommand({
        id: commandId,
        authorizeReplay: authorizeReplaySpy,
        replayAuthorization: {
          features: ['messages.manage'],
          canReplay: async ({ ctx, logEntry }: { ctx: { auth: { sub: string } | null }; logEntry: { snapshotBefore?: { ownerId?: string } | null } }) =>
            ctx.auth?.sub === logEntry.snapshotBefore?.ownerId,
        },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({ id: 'own-msg', commandId, resourceId: 'msg-1', snapshotBefore: { ownerId: 'user-1' } }),
          makeActionLogEntry({ id: 'other-msg', commandId, resourceId: 'msg-2', snapshotBefore: { ownerId: 'user-2' } }),
        ],
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items[0]).toMatchObject({ id: 'own-msg', canUndo: true })
      expect(data.items[1]).toMatchObject({ id: 'other-msg', canUndo: false })
      expect(authorizeReplaySpy).not.toHaveBeenCalled()
    })

    it('supports non-transactional { custom: true, canReplay } preview (auth.users style) and denies { custom: true } without canReplay', async () => {
      const customWithCanReplay = 'test.actions.custom_auth_users_update'
      const customWithoutCanReplay = 'test.actions.custom_without_preview'
      const authorizeReplaySpy = jest.fn(async () => undefined)
      await registerTestCommand({
        id: customWithCanReplay,
        authorizeReplay: authorizeReplaySpy,
        replayAuthorization: {
          custom: true,
          canReplay: async ({ ctx, em, logEntry }: { ctx: { transactionalEm?: unknown }; em: unknown; logEntry: { resourceId?: string | null } }) => {
            // Non-transactional preview must receive em and never require ctx.transactionalEm
            expect(ctx.transactionalEm).toBeUndefined()
            expect(em).toBe(mockEm)
            return logEntry.resourceId === 'user-allowed'
          },
        },
      })
      await registerTestCommand({
        id: customWithoutCanReplay,
        authorizeReplay: authorizeReplaySpy,
        replayAuthorization: { custom: true },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({ id: 'u-1', commandId: customWithCanReplay, resourceId: 'user-allowed' }),
          makeActionLogEntry({ id: 'u-2', commandId: customWithCanReplay, resourceId: 'user-denied' }),
          makeActionLogEntry({ id: 'u-3', commandId: customWithoutCanReplay, resourceId: 'user-no-preview' }),
        ],
        total: 3,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items.map((i: { id: string; canUndo: boolean }) => [i.id, i.canUndo])).toEqual([
        ['u-1', true],
        ['u-2', false],
        ['u-3', false],
      ])
      expect(authorizeReplaySpy).not.toHaveBeenCalled()
    })

    it('previews directory.organizations deleted target with unified includeDeletedOrganization rule', async () => {
      const commandId = 'test.actions.directory_org_delete'
      await registerTestCommand({
        id: commandId,
        replayAuthorization: {
          features: ['directory.organizations.manage'],
          resolveScope: async ({ logEntry }: { logEntry: { resourceId?: string | null; snapshotBefore?: { parentId?: string | null } | null } }) => ({
            tenantId: 'tenant-1',
            organizationId: logEntry.resourceId ?? null,
            includeDeletedOrganization: true,
            recordedParentOrganizationId: logEntry.snapshotBefore?.parentId ?? null,
          }),
        },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-parent',
      })
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: 'org-parent',
        scope: { selectedId: 'org-parent', filterIds: ['org-parent'], allowedIds: ['org-parent'], tenantId: 'tenant-1' },
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          orgs
            .filter((org) => org.id === 'org-parent' || org.ancestorIds?.includes('org-parent'))
            .map((org) => org.id),
      })
      mockRbac.loadAcl.mockImplementation(async (_sub: string, scope: { organizationId: string | null; includeDeletedOrganization?: boolean }) => ({
        isSuperAdmin: false,
        features: scope.organizationId === 'org-parent' || scope.organizationId === 'org-deleted-child'
          ? ['directory.organizations.manage']
          : [],
        organizations: ['org-parent'],
      }))
      mockEm.findOne = jest.fn(async (_entity: unknown, where: { id?: string }) => {
        if (where.id === 'org-deleted-child') {
          return { id: 'org-deleted-child', deletedAt: new Date('2026-12-20T00:00:00.000Z'), ancestorIds: ['org-parent'] }
        }
        if (where.id === 'org-deleted-outside') {
          return { id: 'org-deleted-outside', deletedAt: new Date('2026-12-20T00:00:00.000Z'), ancestorIds: ['org-other'] }
        }
        return null
      })
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            id: 'del-in-scope',
            commandId,
            organizationId: null,
            resourceKind: 'directory.organization',
            resourceId: 'org-deleted-child',
            snapshotBefore: { parentId: 'org-parent' },
          }),
          makeActionLogEntry({
            id: 'del-out-of-scope',
            commandId,
            organizationId: null,
            resourceKind: 'directory.organization',
            resourceId: 'org-deleted-outside',
            snapshotBefore: { parentId: 'org-other' },
          }),
        ],
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items.find((i: { id: string }) => i.id === 'del-in-scope').canUndo).toBe(true)
      expect(data.items.find((i: { id: string }) => i.id === 'del-out-of-scope').canUndo).toBe(false)
    })

    it('fails closed to canUndo: false and reports unexpected non-CrudHttpError failures without failing GET', async () => {
      const telemetry = await import('@open-mercato/shared/lib/telemetry/runtime')
      const reportSpy = jest.spyOn(telemetry, 'reportTelemetryError').mockImplementation(() => {})
      const commandId = 'test.actions.throwing_preview'
      const boom = new Error('unexpected preview db failure')
      await registerTestCommand({
        id: commandId,
        replayAuthorization: {
          features: ['catalog.products.manage'],
          canReplay: async () => {
            throw boom
          },
        },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [makeActionLogEntry({ id: 'err-entry', commandId })],
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      try {
        const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions'))
        expect(res.status).toBe(200)
        const data = await res.json()
        expect(data.items[0]).toMatchObject({ id: 'err-entry', canUndo: false, canRedo: false })
        expect(reportSpy).toHaveBeenCalledWith(boom, expect.objectContaining({
          module: 'audit_logs',
          code: 'audit_logs.replay_preview_evaluation_failed',
        }))
      } finally {
        reportSpy.mockRestore()
      }
    })

    it('selects the newest done entry by createdAt for canUndo regardless of list sort order', async () => {
      const commandId = 'test.actions.sorted_undo_candidate'
      await registerTestCommand({
        id: commandId,
        replayAuthorization: { features: ['catalog.products.manage'] },
      })
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockActionLogs.list.mockResolvedValue({
        items: [
          makeActionLogEntry({
            id: 'older-entry',
            commandId,
            createdAt: new Date('2026-12-26T10:00:00.000Z'),
            updatedAt: new Date('2026-12-26T10:00:00.000Z'),
          }),
          makeActionLogEntry({
            id: 'newer-entry',
            commandId,
            createdAt: new Date('2026-12-26T11:00:00.000Z'),
            updatedAt: new Date('2026-12-26T11:00:00.000Z'),
          }),
        ],
        total: 2,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })

      const res = await GET(makeRequest('http://localhost/api/audit_logs/audit-logs/actions?sortField=createdAt&sortDir=asc'))
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.items.find((i: { id: string }) => i.id === 'older-entry').canUndo).toBe(false)
      expect(data.items.find((i: { id: string }) => i.id === 'newer-entry').canUndo).toBe(true)
    })
  })
})

describeReadScopeCharacterization({
  label: 'GET /api/audit_logs/audit-logs/actions',
  handler: GET,
  kind: 'actions',
  path: 'actions',
  service: mockActionLogs,
  rbac: mockRbac,
  setAuth: (auth) => {
    ;(getAuthFromRequestMock as jest.Mock).mockResolvedValue(auth)
  },
  setFeatureContext: (context) => {
    ;(resolveFeatureCheckContextMock as jest.Mock).mockResolvedValue(context)
  },
  listSchema: actionLogListSchema,
})

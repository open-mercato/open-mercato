/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockEmitEvent = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockRecordIndexerLog = jest.fn()
const mockLoadAcl = jest.fn()
const mockReadCoverageSnapshots = jest.fn()
const mockRefreshCoverageSnapshot = jest.fn()
const mockTranslate = jest.fn((_key: string, fallback?: string) => fallback ?? _key)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: (...args: unknown[]) => mockRecordIndexerLog(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (key: string, fallback?: string) => mockTranslate(key, fallback),
    translate: (key: string, fallback?: string) => mockTranslate(key, fallback),
  })),
}))
jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({ customers: { customer_entity: 'customers:customer_entity' } }),
}))
jest.mock('../../lib/coverage', () => ({
  readCoverageSnapshots: (...args: unknown[]) => mockReadCoverageSnapshots(...args),
  refreshCoverageSnapshot: (...args: unknown[]) => mockRefreshCoverageSnapshot(...args),
}))

import { POST as purgePost } from '../purge'
import { POST as reindexPost } from '../reindex'
import { GET as statusGet } from '../status'

function createKyselyStub() {
  const chain: Record<string, unknown> = {}
  const self = () => chain
  chain.selectFrom = jest.fn(self)
  chain.select = jest.fn(self)
  chain.selectAll = jest.fn(self)
  chain.distinct = jest.fn(self)
  chain.where = jest.fn(self)
  chain.orderBy = jest.fn(self)
  chain.limit = jest.fn(self)
  chain.execute = jest.fn(async () => [])
  return chain
}

describe('Query Index purge, reindex, and status org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitEvent.mockResolvedValue(undefined)
    mockRecordIndexerLog.mockResolvedValue(undefined)
    mockReadCoverageSnapshots.mockResolvedValue(new Map())
    mockRefreshCoverageSnapshot.mockResolvedValue(undefined)
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn().mockResolvedValue(undefined),
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-indexer'],
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['query_index.purge', 'query_index.reindex', 'query_index.status.view'],
      organizations: [ORG_B],
    })
    const db = createKyselyStub()
    const em = {
      getKysely: jest.fn(() => db),
      find: jest.fn(async (Entity: { name?: string }) => {
        if (Entity?.name === 'Organization') {
          return [
            { id: ORG_A, isActive: true, descendantIds: [] },
            { id: ORG_B, isActive: true, descendantIds: [] },
          ]
        }
        return []
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: mockLoadAcl }
        if (name === 'eventBus') return { emitEvent: mockEmitEvent }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })
  })

  it.each([
    ['purge', purgePost, 'query_index.purge', { Cookie: `om_selected_org=${ORG_B}` }, 'org B cookie'],
    ['purge', purgePost, 'query_index.purge', {}, 'no org cookie'],
    ['reindex', reindexPost, 'query_index.reindex', { Cookie: `om_selected_org=${ORG_B}` }, 'org B cookie'],
    ['reindex', reindexPost, 'query_index.reindex', {}, 'no org cookie'],
  ] as const)(
    'POST /api/query_index/%s (%s) emits event and runs guards for org B, never home org A',
    async (name, handler, expectedEvent, cookieHeaders) => {
      const res = await handler(
        new Request(`http://localhost/api/query_index/${name}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...cookieHeaders,
          },
          body: JSON.stringify({ entityType: 'customers:customer_entity' }),
        }),
      )

      expect(res.status).toBe(200)
      expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
        }),
      )
      expect(mockEmitEvent).toHaveBeenCalledWith(
        expectedEvent,
        expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
        expect.anything(),
      )
    },
  )

  it('rejects selecting unauthorized home org A with 422 on purge and reindex', async () => {
    for (const [name, handler] of [
      ['purge', purgePost],
      ['reindex', reindexPost],
    ] as const) {
      const res = await handler(
        new Request(`http://localhost/api/query_index/${name}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Cookie: `om_selected_org=${ORG_A}`,
          },
          body: JSON.stringify({ entityType: 'customers:customer_entity' }),
        }),
      )
      expect(res.status).toBe(422)
      expect(mockEmitEvent).not.toHaveBeenCalled()
    }
  })

  it('rejects explicitly empty organization scope with 403 on purge and reindex', async () => {
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['query_index.purge', 'query_index.reindex'],
      organizations: [],
    })

    for (const [name, handler] of [
      ['purge', purgePost],
      ['reindex', reindexPost],
    ] as const) {
      const res = await handler(
        new Request(`http://localhost/api/query_index/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entityType: 'customers:customer_entity' }),
        }),
      )
      expect(res.status).toBe(403)
      expect(mockEmitEvent).not.toHaveBeenCalled()
    }
  })

  it('supports superadmin own-tenant fallback and rejects foreign-tenant null org with 400', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })

    const ownRes = await purgePost(
      new Request('http://localhost/api/query_index/purge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityType: 'customers:customer_entity' }),
      }),
    )
    expect(ownRes.status).toBe(200)
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'query_index.purge',
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_A }),
      expect.anything(),
    )

    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })

    const foreignRes = await reindexPost(
      new Request('http://localhost/api/query_index/reindex', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityType: 'customers:customer_entity' }),
      }),
    )
    expect(foreignRes.status).toBe(400)
    expect(await foreignRes.json()).toMatchObject({ code: 'organization_scope_required' })
  })

  it.each([
    ['org B cookie', { Cookie: `om_selected_org=${ORG_B}` }],
    ['no org cookie', {}],
  ])('GET /api/query_index/status (%s) reads coverage in org B and never leaks home org A', async (_label, headers) => {
    const res = await statusGet(new Request('http://localhost/api/query_index/status', { headers }))

    expect(res.status).toBe(200)
    expect(mockReadCoverageSnapshots).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
    )
  })

  it('GET /api/query_index/status rejects unauthorized home org A with 422 and clears cookie', async () => {
    const res = await statusGet(
      new Request('http://localhost/api/query_index/status', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockReadCoverageSnapshots).not.toHaveBeenCalled()
  })

  it('GET /api/query_index/status rejects explicitly empty organization scope with 403', async () => {
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['query_index.status.view'],
      organizations: [],
    })

    const res = await statusGet(new Request('http://localhost/api/query_index/status'))

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Organization access denied' })
    expect(mockTranslate).toHaveBeenCalledWith(
      'query_index.errors.organizationAccessDenied',
      'Organization access denied',
    )
    expect(mockReadCoverageSnapshots).not.toHaveBeenCalled()
  })

  it('GET /api/query_index/status allows superadmin all-organizations view (organizationId: null)', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    const res = await statusGet(new Request('http://localhost/api/query_index/status'))

    expect(res.status).toBe(200)
    expect(mockReadCoverageSnapshots).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: null }),
    )
  })
})

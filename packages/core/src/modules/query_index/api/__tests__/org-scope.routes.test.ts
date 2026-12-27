/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockEmitEvent = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockRecordIndexerLog = jest.fn()
const mockLoadAcl = jest.fn()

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
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { POST as purgePost } from '../purge'
import { POST as reindexPost } from '../reindex'

describe('Query Index purge & reindex org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitEvent.mockResolvedValue(undefined)
    mockRecordIndexerLog.mockResolvedValue(undefined)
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
      features: ['query_index.purge', 'query_index.reindex'],
      organizations: [ORG_B],
    })
    const em = {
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
    ['purge', purgePost, 'query_index.purge'],
    ['reindex', reindexPost, 'query_index.reindex'],
  ] as const)('POST /api/query_index/%s emits event and runs guards for org B, never home org A', async (_name, handler, expectedEvent) => {
    const res = await handler(
      new Request(`http://localhost/api/query_index/${_name}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Cookie: `om_selected_org=${ORG_B}`,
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
  })

  it('rejects selecting unauthorized home org A with 422 on purge and reindex', async () => {
    for (const handler of [purgePost, reindexPost]) {
      const res = await handler(
        new Request('http://localhost/api/query_index/purge', {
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
})

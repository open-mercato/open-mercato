/** @jest-environment node */

import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { bindRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const DEAL_ID = '44444444-4444-4444-8444-444444444444'

let mockFixture: RecordAccessFixture | null = null
const mockUserHasAllFeatures = jest.fn(async () => true)
const mockGetGrantedFeatures = jest.fn(async () => ['customers.deals.manage', 'sales.reopen'])
const mockCommandExecute = jest.fn(async () => ({ result: { dealId: DEAL_ID }, logEntry: null }))
const mockRunMutationGuards = jest.fn(async () => ({ ok: true, afterSuccessCallbacks: [] }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({
    id: DEAL_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => ({
  bridgeLegacyGuard: jest.fn(() => null),
  runMutationGuards: (...args: unknown[]) => mockRunMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_k: string, fallback?: string) => fallback ?? _k })),
}))

jest.mock('../../../../lib/interactionRequestContext', () => ({
  resolveAuthActorId: jest.fn(() => USER_ID),
  resolveCustomersRequestContext: jest.fn(async () => ({
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    scope: { filterIds: [ORG_ID], allowedIds: [ORG_ID], selectedId: ORG_ID, tenantId: TENANT_ID },
    em: {},
    commandContext: {},
    container: {
      resolve: (name: string) => ({
        rbacService: {
          userHasAllFeatures: mockUserHasAllFeatures,
          getGrantedFeatures: mockGetGrantedFeatures,
        },
        commandBus: { execute: mockCommandExecute },
        accessScopeQueryHook: mockFixture?.queryHook ?? null,
        accessScopeFieldHook: mockFixture?.fieldHook ?? null,
      } as Record<string, unknown>)[name],
    },
  })),
}))

import { POST } from '../route'

describe('POST /api/customers/deals/reopen — record read guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFixture = null
  })

  it('returns 404 before permission and mutation-guard checks when the deal is outside record read access', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_deal': { kind: 'deny', reason: 'out-of-scope' } },
      canRead: { [`customers:customer_deal:${DEAL_ID}`]: false },
    })

    const response = await POST(new Request('http://localhost/api/customers/deals/reopen', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: DEAL_ID, pipelineStageId: null }),
    }))

    expect(response.status).toBe(404)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockRunMutationGuards).not.toHaveBeenCalled()
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('proceeds to command execution when the deal is readable', async () => {
    mockFixture = createRecordAccessFixture({
      canRead: { [`customers:customer_deal:${DEAL_ID}`]: true },
    })

    const response = await POST(new Request('http://localhost/api/customers/deals/reopen', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: DEAL_ID, pipelineStageId: null }),
    }))

    expect(response.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledTimes(1)
    expect(mockRunMutationGuards).toHaveBeenCalledTimes(1)
    expect(mockCommandExecute).toHaveBeenCalledWith('customers.deals.reopen', expect.anything())
  })

  it('checks the deal with the view feature, not the features of the reopen route', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_deal': (subject) => (
          subject.kind === 'principal' && subject.requiredFeatures.join() === 'customers.deals.view'
            ? { kind: 'unrestricted' }
            : { kind: 'deny', reason: 'reopen-scope' }
        ),
      },
    })
    mockUserHasAllFeatures.mockResolvedValueOnce(false)
    const request = new Request('http://localhost/api/customers/deals/reopen', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: DEAL_ID, pipelineStageId: null }),
    })
    bindRouteFeatureContext(request, { requireFeatures: ['customers.deals.manage', 'sales.reopen'], effectiveOrganizationId: ORG_ID })

    const response = await POST(request)

    expect(response.status).toBe(403)
    expect(mockFixture.decideCalls[0]?.subject).toMatchObject({ effectiveOrganizationId: ORG_ID })
  })
})

/** @jest-environment node */

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GatewayTransaction } from '../../data/entities'
import { createPaymentGatewayService, type PaymentGatewayServiceDeps } from '../../lib/gateway-service'
import { runPaymentGatewayMutationGuardAfterSuccess } from '../guards'
import { POST as capturePayment } from '../capture/route'
import { POST as refundPayment } from '../refund/route'

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: () => ({ enqueue: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('../guards', () => ({
  resolveUserFeatures: jest.fn(() => []),
  runPaymentGatewayMutationGuards: jest.fn(async () => ({ ok: true, afterSuccessCallbacks: [] })),
  runPaymentGatewayMutationGuardAfterSuccess: jest.fn(),
}))

const transactionId = '11111111-1111-4111-8111-111111111111'
const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
const record = { id: transactionId, ...scope, deletedAt: null }
const findOneMock = jest.mocked(findOneWithDecryption)

const invisibleRecords = [
  { name: 'unknown', record: { ...record, id: 'another-transaction' } },
  { name: 'cross-tenant', record: { ...record, tenantId: 'another-tenant' } },
  { name: 'cross-organization', record: { ...record, organizationId: 'another-organization' } },
  { name: 'soft-deleted', record: { ...record, deletedAt: new Date() } },
]

describe.each([
  { action: 'capture', handler: capturePayment },
  { action: 'refund', handler: refundPayment },
])('$action route with the real payment gateway service lookup', ({ action, handler }) => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'user-1', tenantId: scope.tenantId, orgId: scope.organizationId,
    })
  })

  it.each(invisibleRecords)('returns 404 for a $name transaction without resolving provider credentials', async ({ record: storedRecord }) => {
    findOneMock.mockImplementation(async (_manager, _entity, where) => {
      const matches = Object.entries(where).every(([key, value]) => (
        storedRecord[key as keyof typeof storedRecord] === value
      ))
      return matches ? storedRecord as GatewayTransaction : null
    })
    const resolveCredentials = jest.fn()
    const service = createPaymentGatewayService({
      em: {} as PaymentGatewayServiceDeps['em'],
      integrationCredentialsService: { resolve: resolveCredentials } as unknown as PaymentGatewayServiceDeps['integrationCredentialsService'],
    })
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'paymentGatewayService') return service
        if (token === 'em') return {}
        throw new Error(`[internal] unexpected dependency ${token}`)
      },
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)

    const response = await handler(new Request(`http://localhost/api/payment_gateways/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transactionId, amount: 1 }),
    }))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Transaction not found' })
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      GatewayTransaction,
      { id: transactionId, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    expect(resolveCredentials).not.toHaveBeenCalled()
    expect(runPaymentGatewayMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })
})

describe('refund route organization scope (#12014)', () => {
  const HOME_ORG_ID = '00000000-0000-4000-8000-0000000000a1'
  const ORG_B_ID = '00000000-0000-4000-8000-0000000000b2'
  const homeOrgTransaction = { id: transactionId, tenantId: scope.tenantId, organizationId: HOME_ORG_ID, deletedAt: null }

  function useScopedContainer(accessibleOrganizationIds: string[]) {
    const resolveCredentials = jest.fn()
    const service = createPaymentGatewayService({
      em: {} as PaymentGatewayServiceDeps['em'],
      integrationCredentialsService: { resolve: resolveCredentials } as unknown as PaymentGatewayServiceDeps['integrationCredentialsService'],
    })
    const em = {
      find: jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) =>
        (where.id?.$in ?? []).map((id) => ({ id, descendantIds: [] }))),
    }
    const rbacService = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['payment_gateways.refund'],
        organizations: accessibleOrganizationIds,
      })),
    }
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'rbacService') return rbacService
        if (token === 'paymentGatewayService') return service
        throw new Error(`[internal] unexpected dependency ${token}`)
      },
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    return { resolveCredentials }
  }

  function refundRequest(selectedOrganizationId?: string) {
    return new Request('http://localhost/api/payment_gateways/refund', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(selectedOrganizationId ? { cookie: `om_selected_org=${selectedOrganizationId}` } : {}),
      },
      body: JSON.stringify({ transactionId, amount: 1 }),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'user-1', tenantId: scope.tenantId, orgId: HOME_ORG_ID,
    })
    findOneMock.mockImplementation(async (_manager, _entity, where) => {
      const matches = Object.entries(where).every(([key, value]) => (
        homeOrgTransaction[key as keyof typeof homeOrgTransaction] === value
      ))
      return matches ? homeOrgTransaction as GatewayTransaction : null
    })
  })

  it('cannot refund a home-organization transaction with a refund grant scoped to the selected organization', async () => {
    const { resolveCredentials } = useScopedContainer([HOME_ORG_ID, ORG_B_ID])

    const response = await refundPayment(refundRequest(ORG_B_ID))

    expect(response.status).toBe(404)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      GatewayTransaction,
      { id: transactionId, tenantId: scope.tenantId, organizationId: ORG_B_ID, deletedAt: null },
      undefined,
      { tenantId: scope.tenantId, organizationId: ORG_B_ID },
    )
    expect(resolveCredentials).not.toHaveBeenCalled()
    expect(runPaymentGatewayMutationGuardAfterSuccess).not.toHaveBeenCalled()
  })

  it('looks the transaction up in the only allowed organization when the home organization is not accessible', async () => {
    const { resolveCredentials } = useScopedContainer([ORG_B_ID])

    const response = await refundPayment(refundRequest())

    expect(response.status).toBe(404)
    expect(findOneMock).toHaveBeenCalledWith(
      expect.anything(),
      GatewayTransaction,
      { id: transactionId, tenantId: scope.tenantId, organizationId: ORG_B_ID, deletedAt: null },
      undefined,
      { tenantId: scope.tenantId, organizationId: ORG_B_ID },
    )
    expect(resolveCredentials).not.toHaveBeenCalled()
  })

  it('refuses with 422 before any lookup when the selected organization is not accessible', async () => {
    useScopedContainer([ORG_B_ID])

    await expect(refundPayment(refundRequest(HOME_ORG_ID))).rejects.toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
    expect(findOneMock).not.toHaveBeenCalled()
  })
})

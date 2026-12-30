const findWithDecryption = jest.fn()
const reportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args),
}))

import { checkoutTransactionNotificationEnricher } from '../enrichers'
import { CheckoutTransaction } from '../entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

function makeContext(overrides: {
  organizationId?: string
  userHasAllFeatures?: jest.Mock
  resolveFeatureOrganizationAccess?: jest.Mock
} = {}) {
  const userHasAllFeatures = overrides.userHasAllFeatures ?? jest.fn().mockResolvedValue(true)
  const resolveFeatureOrganizationAccess = overrides.resolveFeatureOrganizationAccess ?? jest.fn().mockResolvedValue({
    unrestricted: false,
    filterOrganizationIds: (organizations: Array<{ id: string }>) => organizations.filter((organization) => organization.id === ORG_A).map((organization) => organization.id),
  })
  const em = {}
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'rbacService') return { userHasAllFeatures, resolveFeatureOrganizationAccess }
      throw new Error(`Unexpected resolve: ${name}`)
    }),
  }
  return {
    context: {
      tenantId: TENANT_ID,
      organizationId: overrides.organizationId ?? ORG_A,
      userId: USER_ID,
      em,
      container,
    },
    userHasAllFeatures,
    resolveFeatureOrganizationAccess,
    em,
  }
}

describe('checkoutTransactionNotificationEnricher', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('enriches checkout.transaction.completed notifications with live payer name when user holds checkout.view and checkout.viewPii', async () => {
    const { context, userHasAllFeatures } = makeContext()
    findWithDecryption.mockResolvedValueOnce([
      { id: 'txn-1', firstName: 'Anna', lastName: 'Test', email: 'anna@example.test', customerData: null },
    ])

    const input = [
      {
        id: 'notif-1',
        type: 'checkout.transaction.completed',
        body: 'checkout.notifications.transaction.completed.bodyAnonymous',
        bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
        bodyVariables: { amount: '15.50', currency: 'USD' },
        sourceEntityId: 'txn-1',
      },
    ]

    const result = await checkoutTransactionNotificationEnricher.enrichMany!(input, context)

    expect(userHasAllFeatures).toHaveBeenCalledWith(USER_ID, ['checkout.view', 'checkout.viewPii'], {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })
    expect(result[0]).toMatchObject({
      bodyKey: 'checkout.notifications.transaction.completed.body',
      body: 'checkout.notifications.transaction.completed.body',
      bodyVariables: {
        amount: '15.50',
        currency: 'USD',
        customerName: 'Anna Test',
      },
    })
    // Input object (potentially held in cache) is never mutated.
    expect(input[0].bodyKey).toBe('checkout.notifications.transaction.completed.bodyAnonymous')
    expect(input[0].bodyVariables).toEqual({ amount: '15.50', currency: 'USD' })
  })

  it('redacts legacy stored customerName and falls back to anonymous copy when checkout.viewPii is revoked', async () => {
    const userHasAllFeatures = jest.fn().mockResolvedValue(false)
    const { context } = makeContext({ userHasAllFeatures })

    const input = [
      {
        id: 'notif-legacy',
        type: 'checkout.transaction.completed',
        body: 'checkout.notifications.transaction.completed.body',
        bodyKey: 'checkout.notifications.transaction.completed.body',
        bodyVariables: { customerName: 'Stale Payer', amount: '15.50', currency: 'USD' },
        sourceEntityId: 'txn-1',
      },
    ]

    const result = await checkoutTransactionNotificationEnricher.enrichMany!(input, context)

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(result[0]).toMatchObject({
      bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
      body: 'checkout.notifications.transaction.completed.bodyAnonymous',
      bodyVariables: { amount: '15.50', currency: 'USD' },
    })
    expect(JSON.stringify(result[0])).not.toContain('Stale Payer')
  })

  it('returns anonymous copy when no payer PII remains on the transaction', async () => {
    const { context } = makeContext()
    findWithDecryption.mockResolvedValueOnce([
      { id: 'txn-erased', firstName: null, lastName: null, email: null, customerData: null },
    ])

    const result = await checkoutTransactionNotificationEnricher.enrichMany!(
      [
        {
          id: 'notif-erased',
          type: 'checkout.transaction.completed',
          body: 'checkout.notifications.transaction.completed.body',
          bodyKey: 'checkout.notifications.transaction.completed.body',
          bodyVariables: { customerName: 'erased@example.test', amount: '20.00', currency: 'USD' },
          sourceEntityId: 'txn-erased',
        },
      ],
      context,
    )

    expect(result[0]).toMatchObject({
      bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
      bodyVariables: { amount: '20.00', currency: 'USD' },
    })
    expect(JSON.stringify(result[0])).not.toContain('erased@example.test')
  })

  it('batches mixed-organization authorization and payer reads for a full notification page', async () => {
    const organizationIds = Array.from({ length: 100 }, (_, index) => `org-${index}`)
    const rows = organizationIds.map((organizationId, index) => ({ id: `txn-${index}`, organizationId }))
    const organizations = organizationIds.map((id) => ({ id, ancestorIds: id === 'org-2' ? ['org-0'] : [] }))
    const filterOrganizationIds = jest.fn().mockReturnValue(['org-0', 'org-2'])
    const resolveFeatureOrganizationAccess = jest.fn().mockResolvedValue({ unrestricted: false, filterOrganizationIds })
    const { context, userHasAllFeatures } = makeContext({ organizationId: '', resolveFeatureOrganizationAccess })
    findWithDecryption.mockResolvedValueOnce(rows).mockResolvedValueOnce(organizations).mockResolvedValueOnce([
      { id: 'txn-0', firstName: 'Alice', lastName: 'Allowed', email: null, customerData: null },
      { id: 'txn-2', firstName: 'Child', lastName: 'Allowed', email: null, customerData: null },
    ])
    const input = rows.map((row) => ({
      id: `notif-${row.id}`, type: 'checkout.transaction.completed',
      bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
      bodyVariables: { amount: '10.00', currency: 'USD' }, sourceEntityId: row.id,
    }))

    const result = await checkoutTransactionNotificationEnricher.enrichMany!(input, context)

    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledTimes(1)
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith(USER_ID, ['checkout.view', 'checkout.viewPii'], { tenantId: TENANT_ID })
    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(filterOrganizationIds).toHaveBeenCalledWith(organizations)
    expect(findWithDecryption).toHaveBeenCalledTimes(3)
    expect(findWithDecryption).toHaveBeenNthCalledWith(1, context.em, CheckoutTransaction,
      { id: { $in: rows.map((row) => row.id) }, tenantId: TENANT_ID },
      { fields: ['id', 'organizationId'] }, { tenantId: TENANT_ID })
    expect(findWithDecryption).toHaveBeenNthCalledWith(2, context.em, Organization,
      { id: { $in: organizationIds }, tenant: TENANT_ID, deletedAt: null },
      { fields: ['id', 'ancestorIds'] }, { tenantId: TENANT_ID })
    expect(findWithDecryption).toHaveBeenNthCalledWith(3, context.em, CheckoutTransaction,
      { id: { $in: rows.map((row) => row.id) }, tenantId: TENANT_ID, organizationId: { $in: ['org-0', 'org-2'] } },
      undefined, { tenantId: TENANT_ID })
    expect(result[0].bodyVariables).toEqual({ amount: '10.00', currency: 'USD', customerName: 'Alice Allowed' })
    expect(result[2].bodyVariables).toEqual({ amount: '10.00', currency: 'USD', customerName: 'Child Allowed' })
    expect(result.filter((record) => record.bodyKey === 'checkout.notifications.transaction.completed.bodyAnonymous')).toHaveLength(98)
    expect(input.every((record) => !('customerName' in record.bodyVariables))).toBe(true)
  })

  it('does not decrypt payer fields when no organization grants both features', async () => {
    const { context } = makeContext({ organizationId: '', resolveFeatureOrganizationAccess: jest.fn().mockResolvedValue({
      unrestricted: false, filterOrganizationIds: () => [],
    }) })
    findWithDecryption.mockResolvedValueOnce([{ id: 'txn-denied', organizationId: ORG_B }])
      .mockResolvedValueOnce([{ id: ORG_B, ancestorIds: [] }])

    const result = await checkoutTransactionNotificationEnricher.enrichMany!([{
      type: 'checkout.transaction.completed', sourceEntityId: 'txn-denied',
      bodyKey: 'checkout.notifications.transaction.completed.body',
      bodyVariables: { amount: '10.00', currency: 'USD', customerName: 'Legacy Name' },
    }], context)

    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect(result[0].bodyKey).toBe('checkout.notifications.transaction.completed.bodyAnonymous')
    expect(result[0].bodyVariables).toEqual({ amount: '10.00', currency: 'USD' })
  })

  it('fails closed when batched organization authorization is unavailable', async () => {
    const boom = new Error('rbac unavailable')
    const { context } = makeContext({ organizationId: '', resolveFeatureOrganizationAccess: jest.fn().mockRejectedValue(boom) })
    const result = await checkoutTransactionNotificationEnricher.enrichMany!([{
      type: 'checkout.transaction.completed', sourceEntityId: 'txn-1',
      bodyVariables: { customerName: 'Legacy Name' },
    }], context)
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(result[0].bodyVariables).toEqual({})
    expect(reportTelemetryError).toHaveBeenCalledWith(boom, expect.objectContaining({ code: 'checkout.notification_enricher_failed' }))
  })

  it('reports RBAC construction failures while keeping notifications anonymous', async () => {
    const boom = new Error('rbac construction failed')
    const { context } = makeContext()
    context.container.resolve.mockImplementation(() => { throw boom })

    const result = await checkoutTransactionNotificationEnricher.enrichMany!([{
      type: 'checkout.transaction.completed', sourceEntityId: 'txn-1',
      bodyKey: 'checkout.notifications.transaction.completed.body',
      bodyVariables: { amount: '10.00', currency: 'USD', customerName: 'Legacy Name' },
    }], context)

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(reportTelemetryError).toHaveBeenCalledWith(boom, {
      module: 'checkout', code: 'checkout.notification_rbac_resolution_failed',
    })
    expect(result[0].bodyKey).toBe('checkout.notifications.transaction.completed.bodyAnonymous')
    expect(result[0].bodyVariables).toEqual({ amount: '10.00', currency: 'USD' })
  })

  it('fails closed to anonymous copy and reports telemetry when RBAC lookup fails', async () => {
    const boom = new Error('rbac unavailable')
    const userHasAllFeatures = jest.fn().mockRejectedValue(boom)
    const { context } = makeContext({ userHasAllFeatures })

    const result = await checkoutTransactionNotificationEnricher.enrichMany!(
      [
        {
          id: 'notif-err',
          type: 'checkout.transaction.completed',
          body: 'checkout.notifications.transaction.completed.body',
          bodyKey: 'checkout.notifications.transaction.completed.body',
          bodyVariables: { customerName: 'Secret', amount: '15.50', currency: 'USD' },
          sourceEntityId: 'txn-1',
        },
      ],
      context,
    )

    expect(reportTelemetryError).toHaveBeenCalledWith(
      boom,
      expect.objectContaining({ module: 'checkout', code: 'checkout.notification_enricher_failed' }),
    )
    expect(result[0]).toMatchObject({
      bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
      bodyVariables: { amount: '15.50', currency: 'USD' },
    })
  })
})

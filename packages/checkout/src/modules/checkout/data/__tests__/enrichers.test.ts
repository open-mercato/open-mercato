const findWithDecryption = jest.fn()
const reportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryError(...args),
}))

import { checkoutTransactionNotificationEnricher } from '../enrichers'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

function makeContext(overrides: {
  organizationId?: string
  userHasAllFeatures?: jest.Mock
  loadAcl?: jest.Mock
  emFind?: jest.Mock
} = {}) {
  const userHasAllFeatures = overrides.userHasAllFeatures ?? jest.fn().mockResolvedValue(true)
  const loadAcl = overrides.loadAcl ?? jest.fn().mockResolvedValue({ organizations: [ORG_A] })
  const em = { find: overrides.emFind ?? jest.fn().mockResolvedValue([]) }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'rbacService') return { userHasAllFeatures, loadAcl }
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
    loadAcl,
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

  it('returns anonymous copy immediately after GDPR customer erasure clears transaction PII', async () => {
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

  it('checks checkout.viewPii per transaction organization under All-organizations scope', async () => {
    const userHasAllFeatures = jest.fn(async (_u, _f, scope: { organizationId: string }) => scope.organizationId === ORG_A)
    const loadAcl = jest.fn().mockResolvedValue({ organizations: [ORG_A, ORG_B] })
    const emFind = jest.fn().mockResolvedValue([
      { id: 'txn-a', organizationId: ORG_A },
      { id: 'txn-b', organizationId: ORG_B },
    ])
    const { context } = makeContext({ organizationId: '', userHasAllFeatures, loadAcl, emFind })

    findWithDecryption.mockResolvedValueOnce([
      { id: 'txn-a', firstName: 'Alice', lastName: 'OrgA', email: null, customerData: null },
    ])

    const result = await checkoutTransactionNotificationEnricher.enrichMany!(
      [
        {
          id: 'notif-a',
          type: 'checkout.transaction.completed',
          bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
          bodyVariables: { amount: '10.00', currency: 'USD' },
          sourceEntityId: 'txn-a',
        },
        {
          id: 'notif-b',
          type: 'checkout.transaction.completed',
          bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
          bodyVariables: { amount: '20.00', currency: 'USD' },
          sourceEntityId: 'txn-b',
        },
      ],
      context,
    )

    expect(result[0]).toMatchObject({
      bodyKey: 'checkout.notifications.transaction.completed.body',
      bodyVariables: { amount: '10.00', currency: 'USD', customerName: 'Alice OrgA' },
    })
    expect(result[1]).toMatchObject({
      bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
      bodyVariables: { amount: '20.00', currency: 'USD' },
    })
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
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

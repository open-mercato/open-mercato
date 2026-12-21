const mockReportTelemetryError = jest.fn()
const mockEnabledModules = new Set(['notifications', 'customers'])

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (moduleId: string) => mockEnabledModules.has(moduleId),
}))

import handle, { metadata } from '../credit-limit-exceeded-notification'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '22222222-2222-4222-8222-999999999999'
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const MANAGER_ID = '55555555-5555-4555-8555-555555555555'
const SOURCE_ID = '66666666-6666-4666-8666-666666666666'

const money = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })

function payload(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    creditAccountId: ACCOUNT_ID,
    customerId: CUSTOMER_ID,
    currencyCode: 'EUR',
    requestedAmount: money('650.00'),
    exposure: money('9800'),
    creditLimit: money('10000'),
    sourceType: 'checkout',
    sourceId: SOURCE_ID,
    ...overrides,
  }
}

function context() {
  const createBatch = jest.fn(async () => [])
  const createForFeature = jest.fn(async () => [])
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('from customer_entity_roles')) return [{ user_id: MANAGER_ID }]
    return [{ kind: 'company' }]
  })
  const forked = { execute }
  const em = { fork: jest.fn(() => forked) }
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'notificationService') return { createBatch, createForFeature }
    throw new Error(`[internal] not registered: ${name}`)
  })
  return {
    ctx: { resolve: resolve as <T = unknown>(name: string) => T, tenantId: TENANT_ID, organizationId: ORG_ID },
    createBatch,
    createForFeature,
    execute,
  }
}

beforeEach(() => {
  mockReportTelemetryError.mockClear()
})

describe('credit-limit-exceeded-notification subscriber', () => {
  it('is a persistent subscriber of credit.limit_exceeded', () => {
    expect(metadata).toEqual({
      event: 'customer_groups.credit.limit_exceeded',
      persistent: true,
      id: 'customer_groups:credit-limit-exceeded-notification',
    })
  })

  it('creates one notification for a refused checkout reservation with the stored amounts', async () => {
    const { ctx, createBatch, createForFeature } = context()

    await handle(payload({ requestedAmount: money('179.9982') }), ctx)

    expect(createBatch).toHaveBeenCalledTimes(1)
    expect(createBatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'customer_groups.credit.limit_exceeded',
      recipientUserIds: [MANAGER_ID],
      bodyVariables: { requestedAmount: '179.9982', exposure: '9800', creditLimit: '10000', currencyCode: 'EUR' },
      linkHref: `/backend/customers/companies-v2/${CUSTOMER_ID}?tab=customer_groups.injection.credit-panel`,
    }), { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(createForFeature).not.toHaveBeenCalled()
  })

  it('creates nothing for a refused reinstatement (sourceType order)', async () => {
    const { ctx, createBatch, createForFeature, execute } = context()

    await handle(payload({ sourceType: 'order' }), ctx)

    expect(execute).not.toHaveBeenCalled()
    expect(createBatch).not.toHaveBeenCalled()
    expect(createForFeature).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })

  it.each([
    ['a non-snapshot amount', { requestedAmount: '650.00' }],
    ['an unknown source type', { sourceType: 'invoice' }],
    ['a malformed account id', { creditAccountId: 'account' }],
    ['a missing customer', { customerId: undefined }],
  ])('skips and reports %s without throwing', async (_label, overrides) => {
    const { ctx, createBatch, createForFeature } = context()

    await expect(handle(payload(overrides), ctx)).resolves.toBeUndefined()

    expect(createBatch).not.toHaveBeenCalled()
    expect(createForFeature).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'customer_groups.credit_limit_event_invalid',
    }))
  })

  it('skips and reports an event delivered without a tenant and organization scope', async () => {
    const { ctx, createBatch } = context()

    await expect(handle(payload(), { ...ctx, organizationId: null })).resolves.toBeUndefined()

    expect(createBatch).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'customer_groups.credit_limit_event_invalid',
    }))
  })

  it('skips and reports an event whose scope differs from the subscriber scope', async () => {
    const { ctx, createBatch } = context()

    await handle(payload({ organizationId: OTHER_ORG_ID }), ctx)

    expect(createBatch).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'customer_groups.credit_event_scope_mismatch',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID, creditAccountId: ACCOUNT_ID },
    }))
  })

  it('reports and rethrows a notification failure so the bus redelivers', async () => {
    const { ctx, createBatch } = context()
    const failure = new Error('[internal] notifications down')
    createBatch.mockRejectedValueOnce(failure)

    await expect(handle(payload(), ctx)).rejects.toThrow(failure)

    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'customer_groups',
      code: 'customer_groups.credit_limit_notification_failed',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID, creditAccountId: ACCOUNT_ID },
    }))
  })

  it('reports and rethrows a failed recipient lookup', async () => {
    const { ctx, execute } = context()
    const failure = new Error('[internal] database down')
    execute.mockRejectedValueOnce(failure)

    await expect(handle(payload(), ctx)).rejects.toThrow(failure)

    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, expect.objectContaining({
      code: 'customer_groups.credit_limit_notification_failed',
    }))
  })
})

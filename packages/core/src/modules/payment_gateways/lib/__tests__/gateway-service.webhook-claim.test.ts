import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { createPaymentGatewayService } from '../gateway-service'

const scope = { organizationId: 'org_1', tenantId: 'tenant_1' }

function uniqueViolation(constraint: string): UniqueConstraintViolationException {
  const driverError = Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    { code: '23505', constraint },
  )
  return Object.assign(new UniqueConstraintViolationException(driverError), { code: '23505', constraint })
}

function buildService(failure: Error) {
  const emit = jest.fn(async () => undefined)
  setGlobalEventBus({ emit } as never)
  const write = jest.fn(async () => undefined)
  const em = { fork: () => ({ transactional: async () => { throw failure } }) }
  const service = createPaymentGatewayService({
    em: em as never,
    integrationCredentialsService: { resolve: async () => ({}) } as never,
    integrationLogService: { write, scoped: jest.fn() } as never,
  })
  return { service, emit, write }
}

function webhookUpdate(claimProviderKey?: string) {
  return {
    unifiedStatus: 'captured' as const,
    webhookEvent: { eventType: 'transaction.paid', idempotencyKey: 'evt_1', processed: true, claimProviderKey },
  }
}

describe('syncTransactionStatus webhook claim conflicts', () => {
  it('reports a concurrent claim of the same event as a duplicate without emitting or logging', async () => {
    const { service, emit, write } = buildService(uniqueViolation('gateway_webhook_events_idempotency_unique'))

    await expect(service.syncTransactionStatus('txn_1', webhookUpdate('p24'), scope)).resolves.toEqual({ duplicate: true })

    expect(emit).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it('rethrows a unique violation of another constraint so the delivery is retried', async () => {
    const failure = uniqueViolation('some_other_unique')
    const { service } = buildService(failure)

    await expect(service.syncTransactionStatus('txn_1', webhookUpdate('p24'), scope)).rejects.toBe(failure)
  })

  it('rethrows a claim conflict when the caller did not ask to record the delivery', async () => {
    const failure = uniqueViolation('gateway_webhook_events_idempotency_unique')
    const { service } = buildService(failure)

    await expect(service.syncTransactionStatus('txn_1', webhookUpdate(), scope)).rejects.toBe(failure)
  })
})

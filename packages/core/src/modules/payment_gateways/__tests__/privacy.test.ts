import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import { GatewayPaymentOperation, GatewayTransaction } from '../data/entities'
import { createPaymentGatewayService } from '../lib/gateway-service'
import { createPaymentGatewaysPrivacyHandler } from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.findOne(entity, where, opts),
  ),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const TX_ID = '33333333-3333-4333-8333-333333333333'

describe('payment_gateways privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('payment_gateways', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('paymentGatewayService.clearPersonalData', () => {
  it('clears personal gateway payloads while preserving provider IDs, status, amounts, and currency', async () => {
    const tx: Record<string, unknown> = {
      id: TX_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'stripe',
      providerSessionId: 'cs_live_123',
      gatewayPaymentId: 'pi_live_123',
      gatewayRefundId: 're_live_123',
      unifiedStatus: 'captured',
      gatewayStatus: 'succeeded',
      amount: '100.00',
      capturedAmount: '100.00',
      currencyCode: 'EUR',
      gatewayMetadata: { customerEmail: 'jan@example.com' },
      webhookLog: [{ eventType: 'payment.succeeded', receivedAt: '2026-01-01', idempotencyKey: 'k1', unifiedStatus: 'captured', processed: true }],
      redirectUrl: 'https://checkout.stripe.com/session/secret',
      clientSecret: 'pi_secret_123',
    }
    const op: Record<string, unknown> = {
      id: 'op-1',
      transactionId: TX_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      operationType: 'capture',
      result: { receiptEmail: 'jan@example.com' },
    }

    const flush = jest.fn(async () => {})
    const find = jest.fn(async (entity: unknown) => {
      if (entity === GatewayTransaction) return [tx]
      if (entity === GatewayPaymentOperation) return [op]
      return []
    })

    const service = createPaymentGatewayService({
      em: { find, flush } as never,
      integrationCredentialsService: { resolve: jest.fn() } as never,
    })

    const dryRunRefs = await service.clearPersonalData(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [TX_ID],
      { dryRun: true },
    )
    expect(dryRunRefs).toHaveLength(2)
    expect(flush).not.toHaveBeenCalled()

    const touched = await service.clearPersonalData(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      [TX_ID],
      { dryRun: false },
    )

    expect(touched).toEqual([
      { entityType: 'payment_gateways:gateway_transaction', recordId: TX_ID, organizationId: ORG_ID },
      { entityType: 'payment_gateways:gateway_payment_operation', recordId: 'op-1', organizationId: ORG_ID },
    ])
    expect(flush).toHaveBeenCalledTimes(1)
    expect(tx.gatewayMetadata).toBeNull()
    expect(tx.webhookLog).toBeNull()
    expect(tx.redirectUrl).toBeNull()
    expect(tx.clientSecret).toBeNull()
    expect(op.result).toBeNull()

    // Accounting / provider reconciliation columns stay intact
    expect(tx.providerKey).toBe('stripe')
    expect(tx.providerSessionId).toBe('cs_live_123')
    expect(tx.gatewayPaymentId).toBe('pi_live_123')
    expect(tx.gatewayRefundId).toBe('re_live_123')
    expect(tx.unifiedStatus).toBe('captured')
    expect(tx.amount).toBe('100.00')
    expect(tx.currencyCode).toBe('EUR')
  })
})

describe('createPaymentGatewaysPrivacyHandler', () => {
  it('returns empty results for direct calls (driven via checkout)', async () => {
    const handler = createPaymentGatewaysPrivacyHandler()
    const req = { scope: { tenantId: TENANT_ID }, lookup: {} }
    expect(await handler.countSubject!(req)).toEqual({ sections: [], files: 0 })
    expect(await handler.exportSubject(req)).toEqual({ sections: [] })
    expect(await handler.eraseSubject!(req, { dryRun: true })).toMatchObject({ deleted: 0, anonymized: 0 })
  })
})

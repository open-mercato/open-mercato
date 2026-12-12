import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import { CheckoutTransaction } from '../data/entities'
import { createCheckoutPrivacyHandler } from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'

describe('checkout privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('checkout', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('createCheckoutPrivacyHandler', () => {
  function createMockEm(rows: Array<Record<string, unknown>>) {
    const flush = jest.fn(async () => {})
    const nativeDelete = jest.fn(async () => 1)
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity !== CheckoutTransaction) return []
        if (where.id && typeof where.id === 'object' && '$in' in where.id) {
          const ids = (where.id as { $in: string[] }).$in
          return rows.filter((r) => ids.includes(r.id as string))
        }
        return rows
      }),
      nativeDelete,
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }
    return { em, flush, nativeDelete }
  }

  it('blocks with open_case when a pending or processing transaction exists', async () => {
    const pendingTx = {
      id: 'tx-pending',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      linkId: 'link-1',
      status: 'processing',
      amount: '99.00',
      currencyCode: 'EUR',
      email: 'jan@example.com',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    }
    const { em, flush } = createMockEm([pendingTx])
    const paymentGatewayService = { clearPersonalData: jest.fn(async () => []) }
    const handler = createCheckoutPrivacyHandler({ em: em as never, paymentGatewayService })

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: { emails: ['JAN@example.com'] },
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(res.blockers).toEqual([
      expect.objectContaining({
        table: 'checkout_transactions',
        count: 1,
        reason: 'open_case',
        canFallbackAnonymize: false,
        retainedUntil: null,
      }),
    ])
    expect(flush).not.toHaveBeenCalled()
    expect(paymentGatewayService.clearPersonalData).not.toHaveBeenCalled()
  })

  it('blocks completed payments under strict hard_delete and anonymizes under fallbackToAnonymize', async () => {
    const completedTx: Record<string, unknown> = {
      id: 'tx-completed',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      linkId: 'link-1',
      status: 'completed',
      paymentStatus: 'captured',
      amount: '150.00',
      currencyCode: 'EUR',
      firstName: 'Jan',
      lastName: 'Kowalski',
      email: 'jan@example.com',
      phone: '+48123456789',
      customerData: { customerId: PERSON_ID, company: 'Test' },
      acceptedLegalConsents: { terms: true },
      ipAddress: '127.0.0.1',
      userAgent: 'Mozilla/5.0',
      gatewayTransactionId: 'gw-1',
      createdAt: new Date('2025-03-10T00:00:00Z'),
      updatedAt: new Date('2025-03-10T00:00:00Z'),
    }
    const failedTx: Record<string, unknown> = {
      id: 'tx-failed',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      linkId: 'link-1',
      status: 'failed',
      amount: '50.00',
      currencyCode: 'EUR',
      firstName: 'Jan',
      lastName: 'Kowalski',
      email: 'jan@example.com',
      phone: '+48123456789',
      customerData: { customerId: PERSON_ID },
      acceptedLegalConsents: { terms: true },
      ipAddress: '127.0.0.1',
      userAgent: 'Mozilla/5.0',
      gatewayTransactionId: 'gw-2',
      createdAt: new Date('2025-04-01T00:00:00Z'),
      updatedAt: new Date('2025-04-01T00:00:00Z'),
    }

    const { em, flush, nativeDelete } = createMockEm([completedTx, failedTx])
    const paymentGatewayService = {
      clearPersonalData: jest.fn(async () => [
        { entityType: 'payment_gateways:gateway_transaction', recordId: 'gw-1', organizationId: ORG_ID },
      ]),
    }
    const moduleConfigService = { getValue: jest.fn(async () => 1825) }
    const handler = createCheckoutPrivacyHandler({
      em: em as never,
      paymentGatewayService,
      moduleConfigService,
    })

    // Strict hard_delete blocks
    const blocked = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: { emails: ['jan@example.com'] },
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: false },
    )
    expect(blocked.blockers).toEqual([
      expect.objectContaining({
        table: 'checkout_transactions',
        count: 1,
        reason: 'legal_retention',
        retainedUntil: '2030-03-09',
        canFallbackAnonymize: true,
      }),
    ])
    expect(flush).not.toHaveBeenCalled()

    // Fallback anonymize keeps name/amount/consents/gatewayId on completed, deletes failed, clears gateway
    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: { emails: ['jan@example.com'] },
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )

    expect(res.blockers).toEqual([])
    expect(res.deleted).toBe(1)
    expect(res.retained).toEqual([
      expect.objectContaining({
        table: 'checkout_transactions',
        count: 1,
        reason: 'legal_retention',
        retainedUntil: '2030-03-09',
      }),
    ])
    expect(completedTx.firstName).toBe('Jan')
    expect(completedTx.lastName).toBe('Kowalski')
    expect(completedTx.acceptedLegalConsents).toEqual({ terms: true })
    expect(completedTx.gatewayTransactionId).toBe('gw-1')
    expect(completedTx.email).toBeNull()
    expect(completedTx.phone).toBeNull()
    expect(completedTx.customerData).toBeNull()
    expect(completedTx.ipAddress).toBeNull()
    expect(completedTx.userAgent).toBeNull()
    expect(nativeDelete).toHaveBeenCalled()
    expect(paymentGatewayService.clearPersonalData).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      ['gw-1', 'gw-2'],
      expect.objectContaining({ dryRun: false }),
    )
  })

  it('prunes expired completed payments and clears gateway data', async () => {
    const completedTx: Record<string, unknown> = {
      id: 'tx-old',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'completed',
      firstName: 'Jan',
      lastName: 'Kowalski',
      email: 'jan@example.com',
      gatewayTransactionId: 'gw-old',
      createdAt: new Date('2020-01-01T00:00:00Z'),
    }
    const { em } = createMockEm([completedTx])
    const paymentGatewayService = { clearPersonalData: jest.fn(async () => []) }
    const handler = createCheckoutPrivacyHandler({ em: em as never, paymentGatewayService })

    const res = await handler.pruneExpired!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      new Date('2025-01-01T00:00:00Z'),
      { dryRun: false, limit: 50 },
    )

    expect(res).toEqual({ deleted: 0, anonymized: 1, done: true })
    expect(completedTx.firstName).toBeNull()
    expect(completedTx.lastName).toBeNull()
    expect(completedTx.email).toBeNull()
    expect(paymentGatewayService.clearPersonalData).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      ['gw-old'],
      expect.objectContaining({ dryRun: false }),
    )
  })
})

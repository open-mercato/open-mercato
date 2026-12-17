import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import { CodeReservation, CodeUsage, PromotionUsage } from '../data/entities'
import { createPromotionsPrivacyHandler } from '../lib/privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'

describe('promotions privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('promotions', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('createPromotionsPrivacyHandler', () => {
  it('exports, deletes code reservations, and nulls customerId on code/promotion usages', async () => {
    const reservation = {
      id: 'res-1',
      codeId: 'code-1',
      codeString: 'SAVE10',
      cartId: 'cart-1',
      customerId: PERSON_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      expiresAt: new Date('2026-01-02T00:00:00Z'),
    }
    const codeUsage: Record<string, unknown> = {
      id: 'cu-1',
      codeId: 'code-1',
      cartId: 'cart-1',
      orderId: 'ord-1',
      customerId: PERSON_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      usedAt: new Date('2026-01-01T00:00:00Z'),
    }
    const promoUsage: Record<string, unknown> = {
      id: 'pu-1',
      promotionId: 'promo-1',
      orderId: 'ord-1',
      orderType: 'order',
      customerId: PERSON_ID,
      currency: 'EUR',
      totalDiscountAmount: '10.00',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      registeredAt: new Date('2026-01-01T00:00:00Z'),
    }

    const flush = jest.fn(async () => {})
    const nativeDelete = jest.fn(async () => 1)
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === CodeReservation) return [reservation]
        if (entity === CodeUsage) return [codeUsage]
        if (entity === PromotionUsage) return [promoUsage]
        return []
      }),
      count: jest.fn(async () => 1),
      nativeDelete,
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }

    const handler = createPromotionsPrivacyHandler(em as never)

    const subjects = await handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { identifiers: [{ kind: 'person_id', value: PERSON_ID }] },
    )
    expect(subjects).toEqual([{ kind: 'customers:person', id: PERSON_ID }])

    const exported = await handler.exportSubject({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    })
    expect(exported.sections.map((s) => s.key)).toEqual([
      'promotion_code_reservations',
      'promotion_code_usages',
      'promotion_usages',
    ])

    const dry = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: true, mode: 'anonymize' },
    )
    expect(dry.deleted).toBe(1)
    expect(dry.anonymized).toBe(2)
    expect(flush).not.toHaveBeenCalled()

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(res.deleted).toBe(1)
    expect(res.anonymized).toBe(2)
    expect(nativeDelete).toHaveBeenCalledWith(CodeReservation, expect.any(Object))
    expect(codeUsage.customerId).toBeNull()
    expect(promoUsage.customerId).toBeNull()
    expect(flush).toHaveBeenCalledTimes(1)
  })
})

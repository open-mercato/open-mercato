import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import {
  Cart,
  CartIdempotencyKey,
  CartLine,
  CartMergeLog,
  CartPromotionApplication,
} from '../data/entities'
import { createCartPrivacyHandler } from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const PORTAL_USER_ID = '44444444-4444-4444-8444-444444444444'

describe('cart privacy declaration', () => {
  it('refuses to erase after an unreadable email scan', async () => {
    const encryptedEmail = 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1'
    const em = {
      find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if (where.email) {
          return [{ id: 'opaque-row', email: encryptedEmail }]
        }
        return []
      }),
      nativeDelete: jest.fn(),
      flush: jest.fn(),
    }
    const handler = createCartPrivacyHandler(em as never)
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }
    await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' }))
      .rejects.toThrow('privacy scan did not complete')
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('cart', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('createCartPrivacyHandler', () => {
  it('blocks locked carts with open_case and mutates nothing', async () => {
    const lockedCart = {
      id: 'cart-locked',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'basket',
      status: 'locked',
      customerId: PERSON_ID,
      email: 'jan@example.com',
    }
    const flush = jest.fn()
    const nativeDelete = jest.fn()
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown) => (entity === Cart ? [lockedCart] : [])),
      nativeDelete,
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }

    const handler = createCartPrivacyHandler(em as never)
    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(res.blockers).toEqual([
      expect.objectContaining({
        table: 'carts',
        count: 1,
        reason: 'open_case',
        canFallbackAnonymize: false,
        retainedUntil: null,
      }),
    ])
    expect(flush).not.toHaveBeenCalled()
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it('deletes unlocked carts + children and clears sourceSnapshot on merge logs', async () => {
    const deletableCart: Record<string, unknown> = {
      id: 'cart-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'basket',
      status: 'active',
      channel: 'storefront',
      currencyCode: 'EUR',
      locale: 'en',
      customerId: PERSON_ID,
      customerUserId: PORTAL_USER_ID,
      email: 'jan@example.com',
      note: 'Leave at door',
      totals: {},
      lastActivityAt: new Date('2026-01-01T00:00:00Z'),
      expiresAt: new Date('2026-02-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
    const mergedCart: Record<string, unknown> = {
      id: 'cart-2',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'basket',
      status: 'merged',
      channel: 'storefront',
      currencyCode: 'EUR',
      locale: 'en',
      customerId: PERSON_ID,
      email: 'jan@example.com',
      note: 'Old note',
      buyerDigest: 'digest-1',
      totals: {},
      lastActivityAt: new Date('2026-01-01T00:00:00Z'),
      expiresAt: new Date('2026-02-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
    const line = { id: 'line-1', cartId: 'cart-1', organizationId: ORG_ID, name: 'Hat', quantity: '1', productId: 'p1', lineNumber: 1, createdAt: new Date() }
    const promoApp = { id: 'pa-1', cartId: 'cart-1', organizationId: ORG_ID, promotionId: 'pr1', scope: 'order', appliedAt: new Date() }
    const idemKey = { id: 'ik-1', cartId: 'cart-1', organizationId: ORG_ID, key: 'k1', responseStatus: 200, createdAt: new Date() }
    const mergeLog: Record<string, unknown> = {
      id: 'ml-1',
      sourceCartId: 'cart-2',
      targetCartId: 'cart-other',
      proposalCartId: null,
      strategy: 'sum',
      sourceSnapshot: [{ sku: 'SKU-1', customerEmail: 'jan@example.com' }],
      outcome: [],
      mergedByActorId: PERSON_ID,
      organizationId: ORG_ID,
      createdAt: new Date(),
    }

    const deletedEntities: unknown[] = []
    const flush = jest.fn(async () => {})
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Cart) {
          if (where.proposedToCartId) return []
          if (where.id && typeof where.id === 'object' && '$in' in where.id) {
            const ids = (where.id as { $in: string[] }).$in
            return [deletableCart, mergedCart].filter((c) => ids.includes(c.id as string))
          }
          return [deletableCart, mergedCart]
        }
        if (entity === CartLine) return [line]
        if (entity === CartPromotionApplication) return [promoApp]
        if (entity === CartIdempotencyKey) return [idemKey]
        if (entity === CartMergeLog) return [mergeLog]
        return []
      }),
      count: jest.fn(async () => 1),
      nativeDelete: jest.fn(async (entity: unknown) => {
        deletedEntities.push(entity)
        return 1
      }),
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }

    const handler = createCartPrivacyHandler(em as never)

    const subjects = await handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { emails: ['jan@example.com'] },
    )
    expect(subjects).toEqual(
      expect.arrayContaining([
        { kind: 'customers:person', id: PERSON_ID },
        { kind: 'customer_accounts:user', id: PORTAL_USER_ID },
      ]),
    )

    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    }
    const strict = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })

    expect(strict).toMatchObject({
      deleted: 0,
      anonymized: 0,
      blockers: [{ reason: 'referential_integrity', canFallbackAnonymize: true }],
    })
    expect(flush).not.toHaveBeenCalled()

    const res = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })

    expect(res.retained).toEqual([expect.objectContaining({ table: 'carts', reason: 'other_party', count: 1 })])
    expect(res.blockers).toEqual([])
    expect(res.deleted).toBe(4) // line + promoApp + idemKey + deletableCart
    expect(res.anonymized).toBe(2) // mergeLog + restricted mergedCart
    expect(mergeLog.sourceSnapshot).toEqual([])
    expect(mergeLog.mergedByActorId).toBeNull()
    expect(mergedCart.customerId).toBeNull()
    expect(mergedCart.email).toBeNull()
    expect(mergedCart.note).toBeNull()
    expect(deletedEntities).toEqual(
      expect.arrayContaining([CartIdempotencyKey, CartPromotionApplication, CartLine, Cart]),
    )
    expect(flush).toHaveBeenCalledTimes(1)
  })
})

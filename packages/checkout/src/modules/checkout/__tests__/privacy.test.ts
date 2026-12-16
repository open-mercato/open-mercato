import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import { CheckoutTransaction } from '../data/entities'
import { defaultEncryptionMaps } from '../encryption'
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

  it('reports an expired subject-resolution scan without claiming it completed', async () => {
    const { em } = createMockEm([])
    const handler = createCheckoutPrivacyHandler({ em: em as never })
    const markScanIncomplete = jest.fn()
    await expect(handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { emails: ['jan@example.com'] },
      { deadlineMs: 0, markScanIncomplete },
    )).resolves.toEqual([])
    expect(markScanIncomplete).toHaveBeenCalledTimes(1)
    expect(em.find).not.toHaveBeenCalled()
  })

  it.each([true, false])('fails closed on unreadable lookup ciphertext when dryRun is %s', async (dryRun) => {
    const { em, flush, nativeDelete } = createMockEm([
      { id: 'opaque-row', email: 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1' },
    ])
    const handler = createCheckoutPrivacyHandler({ em: em as never })
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }

    await expect(handler.eraseSubject!(request, { dryRun, mode: 'hard_delete' }))
      .rejects.toThrow('Checkout privacy scan did not complete')
    expect(flush).not.toHaveBeenCalled()
    expect(nativeDelete).not.toHaveBeenCalled()
  })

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
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      CheckoutTransaction,
      { tenantId: TENANT_ID, organizationId: ORG_ID, id: { $in: ['tx-completed'] } },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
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

  it('decrypts freshly loaded managed records before minimizing retained payments', async () => {
    const actualFind = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/find')>(
      '@open-mercato/shared/lib/encryption/find',
    ).findWithDecryption
    const tenantKey = Buffer.alloc(32, 7).toString('base64')
    const entityId = 'checkout:checkout_transaction'
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    registerEntityIds({ checkout: { checkout_transaction: entityId } })
    const stored = {
      id: 'tx-encrypted',
      ...scope,
      status: 'completed',
      email: encryptWithAesGcm('jan@example.com', tenantKey).value,
      firstName: encryptWithAesGcm('Jan', tenantKey).value,
      __meta: {
        className: 'CheckoutTransaction',
        properties: {
          firstName: { name: 'firstName', fieldNames: ['first_name'] },
          email: { name: 'email', fieldNames: ['email'] },
        },
      },
    }
    const managed = { ...stored }
    const { em, flush } = createMockEm([])
    const find = jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
      where.id ? [managed] : [{ ...stored }],
    )
    em.find = find
    em.execute = jest.fn(async () => [{
      entity_id: entityId,
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      fields_json: defaultEncryptionMaps.find((entry) => entry.entityId === entityId)?.fields,
    }])
    const dek = { tenantId: TENANT_ID, key: tenantKey, fetchedAt: Date.now() }
    const encryptionService = new TenantDataEncryptionService(em as never, {
      kms: { getTenantDek: async () => dek, createTenantDek: async () => dek, isHealthy: () => true },
      isolatedKeyCache: true,
    })
    const originalToggle = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    try {
      await jest.mocked(findWithDecryption).withImplementation(
        (manager, entityName, where, options, decryptScope) =>
          actualFind(manager, entityName, where, options, { ...decryptScope, encryptionService }),
        async () => {
          const handler = createCheckoutPrivacyHandler({ em: em as never })
          const result = await handler.eraseSubject!(
            { scope, lookup: { emails: ['jan@example.com'] } },
            { dryRun: false, mode: 'anonymize' },
          )
          expect(result.touched).toEqual([
            { entityType: entityId, recordId: stored.id, organizationId: ORG_ID },
          ])
          expect(find).toHaveBeenCalledTimes(2)
          expect(flush).toHaveBeenCalledTimes(1)
          expect(managed.firstName).toBe('Jan')
          expect(managed.email).toBeNull()
        },
      )
    } finally {
      if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    }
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
<<<<<<< HEAD
=======

describe('createCheckoutSessionPrivacyHandler', () => {
  const OTHER_PERSON_ID = '44444444-4444-4444-8444-444444444444'
  const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

  function session(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      cartId: 'cart-1',
      channel: 'storefront',
      status: 'open',
      step: 'addresses',
      currencyCode: 'EUR',
      locale: 'en',
      email: null,
      phone: null,
      customerId: null,
      shippingAddress: null,
      billingAddress: null,
      billingSameAsShipping: true,
      expiresAt: new Date('2026-12-14T10:00:00Z'),
      createdAt: new Date('2026-12-14T09:00:00Z'),
      updatedAt: new Date('2026-12-14T09:00:00Z'),
      ...overrides,
    }
  }

  function createSessionEm(rows: Array<Record<string, unknown>>) {
    const flush = jest.fn(async () => {})
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity !== CheckoutSession) return []
        if (where.id && typeof where.id === 'object' && '$in' in where.id) {
          const ids = (where.id as { $in: string[] }).$in
          const excluded = (where.status as { $nin?: string[] } | undefined)?.$nin ?? []
          return rows.filter((row) => ids.includes(row.id as string) && !excluded.includes(row.status as string))
        }
        return rows.map((row) => ({ ...row }))
      }),
      nativeUpdate: jest.fn(),
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }
    return { em, flush }
  }

  const address = { addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }

  it('matches sessions by decrypted e-mail and by the copied customer id, and exports them', async () => {
    const byEmail = session({ id: 'session-email', email: 'Jan@Example.com', phone: '+48123', shippingAddress: address })
    const byPerson = session({ id: 'session-person', customerId: PERSON_ID, consentFlags: { marketing: true } })
    const unrelated = session({ id: 'session-other', email: 'other@example.com', customerId: OTHER_PERSON_ID })
    const { em } = createSessionEm([byEmail, byPerson, unrelated])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })
    const request = {
      scope,
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { emails: ['jan@example.com'] },
    }

    const exported = await handler.exportSubject(request)
    expect(exported.sections).toHaveLength(1)
    expect(exported.sections[0].key).toBe('checkout_sessions')
    expect(exported.sections[0].records.map((record) => record.id)).toEqual(['session-email', 'session-person'])
    expect(exported.sections[0].records[0]).toEqual(expect.objectContaining({
      email: 'Jan@Example.com',
      phone: '+48123',
      shippingAddress: address,
    }))
    expect(exported.sections[0].records[1]).toEqual(expect.objectContaining({ consentFlags: { marketing: true } }))

    await expect(handler.countSubject!(request)).resolves.toEqual({
      sections: [{ key: 'checkout_sessions', records: 2 }],
      files: 0,
    })
    await expect(handler.findSubjects!(scope, { emails: ['jan@example.com'] }, {})).resolves.toEqual([])
    await expect(handler.findSubjects!(scope, { identifiers: [{ kind: 'person_id', value: PERSON_ID }] }, {}))
      .resolves.toEqual([{ kind: 'customers:person', id: PERSON_ID }])
  })

  it('anonymizes e-mail, phone, addresses, customer identifiers, and consent metadata through the ORM and keeps the session row', async () => {
    const PORTAL_USER_ID = '55555555-5555-4555-8555-555555555555'
    const row = session({
      id: 'session-1',
      status: 'canceled',
      email: 'jan@example.com',
      phone: '+48123',
      customerId: PERSON_ID,
      customerUserId: PORTAL_USER_ID,
      consentFlags: { marketing: true },
      termsAcceptedAt: new Date('2026-12-14T09:05:00Z'),
      shippingAddress: address,
      billingAddress: address,
    })
    const { em, flush } = createSessionEm([row])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })

    const result = await handler.eraseSubject!(
      { scope, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.blockers).toEqual([])
    expect(result.anonymized).toBe(1)
    expect(result.anonymizedRefs).toEqual([{ entityType: 'checkout:checkout_session', recordId: 'session-1', organizationId: ORG_ID }])
    expect(result.tableBreakdown).toEqual([{ table: 'checkout_sessions', action: 'anonymize', count: 1 }])
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      CheckoutSession,
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        id: { $in: ['session-1'] },
      },
      { lockMode: expect.anything(), refresh: true, orderBy: { id: 'asc' } },
      scope,
    )
    expect(row).toEqual(expect.objectContaining({
      email: null,
      phone: null,
      shippingAddress: null,
      billingAddress: null,
      customerId: null,
      customerUserId: null,
      consentFlags: null,
      termsAcceptedAt: null,
      status: 'canceled',
    }))
    expect(flush).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('matches, exports, resolves, and erases sessions by customer_accounts:user and portal_user_id', async () => {
    const PORTAL_USER_ID = '55555555-5555-4555-8555-555555555555'
    const row = session({
      id: 'session-portal',
      status: 'completed',
      email: 'portal@example.com',
      customerId: PERSON_ID,
      customerUserId: PORTAL_USER_ID,
      consentFlags: { terms: true },
      termsAcceptedAt: new Date('2026-12-14T09:05:00Z'),
    })
    const { em, flush } = createSessionEm([row])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })

    await expect(
      handler.findSubjects!(scope, { identifiers: [{ kind: 'portal_user_id', value: PORTAL_USER_ID }] }, {}),
    ).resolves.toEqual([
      { kind: 'customers:person', id: PERSON_ID },
      { kind: 'customer_accounts:user', id: PORTAL_USER_ID },
    ])

    const request = {
      scope,
      subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID },
      lookup: {},
    }
    await expect(handler.countSubject!(request)).resolves.toEqual({
      sections: [{ key: 'checkout_sessions', records: 1 }],
      files: 0,
    })
    const exported = await handler.exportSubject(request)
    expect(exported.sections[0].records.map((r) => r.id)).toEqual(['session-portal'])

    const erased = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(erased.anonymized).toBe(1)
    expect(row.customerId).toBeNull()
    expect(row.customerUserId).toBeNull()
    expect(row.consentFlags).toBeNull()
    expect(row.termsAcceptedAt).toBeNull()
    expect(row.email).toBeNull()
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('reports the anonymization on a dry run without writing', async () => {
    const row = session({ id: 'session-dry', email: 'jan@example.com' })
    const { em, flush } = createSessionEm([row])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })

    const result = await handler.eraseSubject!(
      { scope, lookup: { emails: ['jan@example.com'] } },
      { dryRun: true, mode: 'anonymize' },
    )

    expect(result.anonymized).toBe(1)
    expect(row.email).toBe('jan@example.com')
    expect(flush).not.toHaveBeenCalled()
  })

  it.each(['submitting', 'awaiting_payment'])('blocks erasure while a session is %s', async (status) => {
    const row = session({ id: 'session-live', status, email: 'jan@example.com' })
    const { em, flush } = createSessionEm([row])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })

    const result = await handler.eraseSubject!(
      { scope, lookup: { emails: ['jan@example.com'] } },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.blockers).toEqual([
      expect.objectContaining({ table: 'checkout_sessions', count: 1, reason: 'open_case', canFallbackAnonymize: false }),
    ])
    expect(row.email).toBe('jan@example.com')
    expect(flush).not.toHaveBeenCalled()
  })

  it('reports a blocker when a session starts submitting after the scan', async () => {
    const row = session({ id: 'session-late', status: 'open', email: 'jan@example.com', phone: '+48123' })
    const { em, flush } = createSessionEm([row])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })
    const scanFind = em.find as jest.Mock
    scanFind.mockImplementationOnce(async () => {
      const snapshot = [{ ...row }]
      row.status = 'submitting'
      return snapshot
    })

    const result = await handler.eraseSubject!(
      { scope, lookup: { emails: ['jan@example.com'] } },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.blockers).toEqual([
      expect.objectContaining({ table: 'checkout_sessions', count: 1, reason: 'open_case' }),
    ])
    expect(result.anonymized).toBe(0)
    expect(result.anonymizedRefs).toEqual([])
    expect(row.email).toBe('jan@example.com')
    expect(row.phone).toBe('+48123')
    expect(flush).not.toHaveBeenCalled()
  })

  it('fails closed on an e-mail it cannot decrypt', async () => {
    const { em, flush } = createSessionEm([
      session({ id: 'session-opaque', email: 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1' }),
    ])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })

    await expect(handler.eraseSubject!(
      { scope, lookup: { emails: ['jan@example.com'] } },
      { dryRun: false, mode: 'anonymize' },
    )).rejects.toThrow('Checkout privacy scan did not complete')
    expect(flush).not.toHaveBeenCalled()
  })

  it('returns nothing for another subject kind or an empty lookup', async () => {
    const { em } = createSessionEm([session({ id: 'session-1', email: 'jan@example.com', customerId: PERSON_ID })])
    const handler = createCheckoutSessionPrivacyHandler({ em: em as never })

    await expect(handler.exportSubject({ scope, subject: { kind: 'auth:user', id: PERSON_ID }, lookup: {} }))
      .resolves.toEqual({ sections: [] })
    await expect(handler.exportSubject({ scope, lookup: {} })).resolves.toEqual({ sections: [] })
    expect(em.find).not.toHaveBeenCalled()
  })
})
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

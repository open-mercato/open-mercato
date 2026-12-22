/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { SalesCreditMemo, SalesInvoice, SalesOrder } from '../../data/entities'
import englishTranslations from '../../i18n/en.json'
import polishTranslations from '../../i18n/pl.json'

const mockTranslate = jest.fn((key: string, fallback?: string) => fallback ?? key)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: mockTranslate,
    translate: mockTranslate,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

type FindOptions = { lockMode?: LockMode; refresh?: boolean }
type DecryptionScope = { organizationId: string; tenantId: string }
type LookupEm = {
  findOne: (
    entity: unknown,
    where: unknown,
    options?: FindOptions,
    scope?: DecryptionScope,
  ) => Promise<unknown>
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: async (
    em: LookupEm,
    entity: unknown,
    where: unknown,
    options?: FindOptions,
    scope?: DecryptionScope,
  ) => em.findOne(entity, where, options, scope),
}))

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '88888888-8888-4888-8888-888888888888'
const CREDIT_MEMO_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_ID = '55555555-5555-4555-8555-555555555555'
const INVOICE_ID = '66666666-6666-4666-8666-666666666666'
const BEFORE_UPDATED_AT = '2026-11-20T10:00:00.000Z'
const AFTER_UPDATED_AT = '2026-11-20T10:05:00.000Z'
const LATER_UPDATED_AT = '2026-11-20T10:10:00.000Z'

type CreditMemoHeaderSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  creditMemoNumber: string
  orderId: string | null
  invoiceId: string | null
  statusEntryId: string | null
  status: string | null
  reason: string | null
  issueDate: string | Date | null
  currencyCode: string
  subtotalNetAmount: string
  subtotalGrossAmount: string
  taxTotalAmount: string
  grandTotalNetAmount: string
  grandTotalGrossAmount: string
  metadata: Record<string, unknown> | null
  customFieldSetId: string | null
  customFields: Record<string, unknown> | null
  updatedAt?: string | Date | null
}

function buildSnapshot(overrides: Partial<CreditMemoHeaderSnapshot> = {}) {
  return {
    creditMemo: {
      id: CREDIT_MEMO_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      creditMemoNumber: 'CM-BEFORE',
      orderId: ORDER_ID,
      invoiceId: INVOICE_ID,
      statusEntryId: null,
      status: 'draft',
      reason: 'Before reason',
      issueDate: '2026-07-02T00:00:00.000Z',
      currencyCode: 'EUR',
      subtotalNetAmount: '50',
      subtotalGrossAmount: '61.5',
      taxTotalAmount: '11.5',
      grandTotalNetAmount: '50',
      grandTotalGrossAmount: '61.5',
      metadata: { source: 'before', nested: { a: 1, b: 2 } },
      customFieldSetId: null,
      customFields: null,
      updatedAt: BEFORE_UPDATED_AT,
      ...overrides,
    },
    lines: [],
  }
}

function buildAfterSnapshot(overrides: Partial<CreditMemoHeaderSnapshot> = {}) {
  return buildSnapshot({
    creditMemoNumber: 'CM-AFTER',
    status: 'issued',
    reason: 'After reason',
    issueDate: '2026-07-05T00:00:00.000Z',
    currencyCode: 'PLN',
    subtotalNetAmount: '100',
    subtotalGrossAmount: '123',
    taxTotalAmount: '23',
    grandTotalNetAmount: '100',
    grandTotalGrossAmount: '123',
    metadata: { nested: { b: 2, a: 1 }, source: 'after' },
    updatedAt: AFTER_UPDATED_AT,
    ...overrides,
  })
}

function makeCreditMemoEntity(overrides: Partial<SalesCreditMemo> = {}): SalesCreditMemo {
  return Object.assign(new SalesCreditMemo(), {
    id: CREDIT_MEMO_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    creditMemoNumber: 'CM-AFTER',
    order: { id: ORDER_ID } as SalesOrder,
    invoice: { id: INVOICE_ID } as SalesInvoice,
    statusEntryId: null,
    status: 'issued',
    reason: 'After reason',
    issueDate: new Date('2026-07-05T00:00:00.000Z'),
    currencyCode: 'PLN',
    subtotalNetAmount: '100',
    subtotalGrossAmount: '123',
    taxTotalAmount: '23',
    grandTotalNetAmount: '100',
    grandTotalGrossAmount: '123',
    metadata: { source: 'after', nested: { a: 1, b: 2 } },
    customFieldSetId: null,
    deletedAt: null,
    updatedAt: new Date(AFTER_UPDATED_AT),
    ...overrides,
  })
}

function makeHarness(
  currentRow: SalesCreditMemo | null,
  options: {
    authTenantId?: string
    authOrgId?: string
    onLock?: () => void
    allowSnapshotRefresh?: boolean
  } = {},
) {
  let inTransaction = false
  const em = {
    fork() {
      return this
    },
    begin: jest.fn(async () => {
      inTransaction = true
    }),
    commit: jest.fn(async () => {
      inTransaction = false
    }),
    rollback: jest.fn(async () => {
      inTransaction = false
    }),
    findOne: jest.fn(async (
      entity: unknown,
      where: unknown,
      findOptions?: FindOptions,
      scope?: DecryptionScope,
    ) => {
      if (entity !== SalesCreditMemo) return null
      expect(inTransaction).toBe(true)
      expect(where).toEqual({ id: CREDIT_MEMO_ID, organizationId: ORG_ID, tenantId: TENANT_ID, deletedAt: null })
      if (options.allowSnapshotRefresh && findOptions?.lockMode === undefined) {
        expect(findOptions).toMatchObject({ refresh: true })
      } else {
        expect(findOptions).toMatchObject({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        options.onLock?.()
      }
      expect(scope).toEqual({ organizationId: ORG_ID, tenantId: TENANT_ID })
      return currentRow
    }),
    find: jest.fn(async () => []),
    getReference: jest.fn((entity: unknown, id: string) => ({ entity, id })),
    flush: jest.fn(async () => undefined),
  }

  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: {
      tenantId: options.authTenantId ?? TENANT_ID,
      orgId: options.authOrgId ?? ORG_ID,
      sub: 'user-1',
    },
    selectedOrganizationId: options.authOrgId ?? ORG_ID,
    organizationScope: null,
    organizationIds: [options.authOrgId ?? ORG_ID],
  }

  return { em, ctx }
}

describe('sales.credit_memos.update undo staleness and locking', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockTranslate.mockImplementation(createFallbackTranslator(englishTranslations))
  })

  const getHandler = () => {
    const handler = commandRegistry.get('sales.credit_memos.update')
    if (!handler) throw new Error('[internal] sales.credit_memos.update command not registered')
    return handler
  }

  it.each([
    ['timestamped', AFTER_UPDATED_AT],
    ['legacy', undefined],
  ])('restores a matching %s snapshot under the scoped row lock', async (_format, updatedAt) => {
    const before = buildSnapshot()
    const after = buildAfterSnapshot({ updatedAt })
    const current = makeCreditMemoEntity({
      subtotalNetAmount: '100.0000',
      subtotalGrossAmount: '123.00',
      taxTotalAmount: '23.0000',
      grandTotalNetAmount: '100.00',
      grandTotalGrossAmount: '123.0000',
      metadata: { source: 'after', nested: { a: 1, b: 2 } },
    })
    const { em, ctx } = makeHarness(current)

    await getHandler().undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx,
    })

    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.findOne).toHaveBeenCalledWith(
      SalesCreditMemo,
      {
        id: CREDIT_MEMO_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        deletedAt: null,
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { organizationId: ORG_ID, tenantId: TENANT_ID },
    )
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(em.rollback).not.toHaveBeenCalled()
    expect(current.creditMemoNumber).toBe('CM-BEFORE')
    expect(current.status).toBe('draft')
    expect(current.reason).toBe('Before reason')
    expect(current.issueDate).toEqual(new Date('2026-07-02T00:00:00.000Z'))
    expect(current.currencyCode).toBe('EUR')
    expect(current.subtotalNetAmount).toBe('50')
    expect(current.subtotalGrossAmount).toBe('61.5')
    expect(current.taxTotalAmount).toBe('11.5')
    expect(current.grandTotalNetAmount).toBe('50')
    expect(current.grandTotalGrossAmount).toBe('61.5')
    expect(current.metadata).toEqual({ source: 'before', nested: { a: 1, b: 2 } })
    expect(current.metadata).not.toBe(before.creditMemo.metadata)
  })

  it('refuses with 409 and rolls back without overwriting when a later edit modified a header field', async () => {
    const before = buildSnapshot()
    const after = buildAfterSnapshot({ updatedAt: undefined })
    const current = makeCreditMemoEntity({
      reason: 'Later concurrent edit',
    })
    const { em, ctx } = makeHarness(current)

    await expect(
      getHandler().undo!({
        input: {},
        logEntry: { commandPayload: { undo: { before, after } } },
        ctx,
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: englishTranslations['sales.documents.errors.undoStaleCreditMemo'] },
    })

    expect(current.reason).toBe('Later concurrent edit')
    expect(current.creditMemoNumber).toBe('CM-AFTER')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it.each<[string, Partial<SalesCreditMemo>]>([
    ['creditMemoNumber', { creditMemoNumber: 'CM-LATER' }],
    ['order', { order: null }],
    ['invoice', { invoice: null }],
    ['statusEntryId', { statusEntryId: '77777777-7777-4777-8777-777777777777' }],
    ['status', { status: 'voided' }],
    ['issueDate', { issueDate: new Date('2026-07-09T00:00:00.000Z') }],
    ['currencyCode', { currencyCode: 'USD' }],
    ['subtotalNetAmount', { subtotalNetAmount: '100.0001' }],
    ['subtotalGrossAmount', { subtotalGrossAmount: '123.01' }],
    ['taxTotalAmount', { taxTotalAmount: '24' }],
    ['grandTotalNetAmount', { grandTotalNetAmount: '101' }],
    ['grandTotalGrossAmount', { grandTotalGrossAmount: '124' }],
    ['metadata', { metadata: { source: 'after', nested: { a: 1, b: 999 } } }],
    ['customFieldSetId', { customFieldSetId: '77777777-7777-4777-8777-777777777777' }],
  ])('refuses with 409 when %s diverged after the logged update', async (_field, divergence) => {
    const before = buildSnapshot()
    const after = buildAfterSnapshot({ updatedAt: undefined })
    const current = makeCreditMemoEntity(divergence)
    const { em, ctx } = makeHarness(current)

    await expect(
      getHandler().undo!({
        input: {},
        logEntry: { commandPayload: { undo: { before, after } } },
        ctx,
      }),
    ).rejects.toMatchObject({ status: 409 })

    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 when a concurrent edit commits before the undo row lock is acquired', async () => {
    const before = buildSnapshot()
    const after = buildAfterSnapshot()
    const current = makeCreditMemoEntity()
    const { em, ctx } = makeHarness(current, {
      onLock: () => {
        current.updatedAt = new Date(LATER_UPDATED_AT)
      },
    })
    mockTranslate.mockImplementation(createFallbackTranslator(polishTranslations))

    await expect(
      getHandler().undo!({
        input: {},
        logEntry: { commandPayload: { undo: { before, after } } },
        ctx,
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: polishTranslations['sales.documents.errors.undoStaleCreditMemo'] },
    })

    expect(current.creditMemoNumber).toBe('CM-AFTER')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 when the credit memo was deleted after the logged update', async () => {
    const before = buildSnapshot()
    const after = buildSnapshot({ creditMemoNumber: 'CM-AFTER', updatedAt: AFTER_UPDATED_AT })
    const { em, ctx } = makeHarness(null)

    await expect(
      getHandler().undo!({
        input: {},
        logEntry: { commandPayload: { undo: { before, after } } },
        ctx,
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: englishTranslations['sales.documents.errors.undoStaleCreditMemo'] },
    })

    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it('keeps the later edit when the log contains no after snapshot to verify', async () => {
    const before = buildSnapshot()
    const current = makeCreditMemoEntity({ reason: 'Changed later' })
    const { em, ctx } = makeHarness(current)

    await expect(getHandler().undo!({
      input: {},
      logEntry: { commandPayload: { undo: { before } } },
      ctx,
    })).rejects.toMatchObject({ status: 409 })

    expect(current.reason).toBe('Changed later')
    expect(em.getReference).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('compares the stored snapshotAfter when the undo envelope only contains before', async () => {
    const before = buildSnapshot()
    const current = makeCreditMemoEntity()
    const { em, ctx } = makeHarness(current)
    const logEntry = { commandPayload: { undo: { before } }, snapshotAfter: buildAfterSnapshot() }

    current.reason = 'Changed later'
    await expect(getHandler().undo!({ input: {}, logEntry, ctx })).rejects.toMatchObject({ status: 409 })
    expect(current.reason).toBe('Changed later')
    expect(em.flush).not.toHaveBeenCalled()

    current.reason = 'After reason'
    await getHandler().undo!({ input: {}, logEntry, ctx })
    expect(current.reason).toBe('Before reason')
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(em.commit).toHaveBeenCalledTimes(1)
  })

  it('rejects cross-tenant and cross-organization snapshots before opening a transaction or locking the row', async () => {
    const before = buildSnapshot()
    const after = buildSnapshot({ creditMemoNumber: 'CM-AFTER' })
    const current = makeCreditMemoEntity()

    const wrongTenant = makeHarness(current, { authTenantId: OTHER_TENANT_ID })
    await expect(
      getHandler().undo!({
        input: {},
        logEntry: { commandPayload: { undo: { before, after } } },
        ctx: wrongTenant.ctx,
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(wrongTenant.em.begin).not.toHaveBeenCalled()
    expect(wrongTenant.em.findOne).not.toHaveBeenCalled()

    const wrongOrg = makeHarness(current, { authOrgId: OTHER_ORG_ID })
    await expect(
      getHandler().undo!({
        input: {},
        logEntry: { commandPayload: { undo: { before, after } } },
        ctx: wrongOrg.ctx,
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(wrongOrg.em.begin).not.toHaveBeenCalled()
    expect(wrongOrg.em.findOne).not.toHaveBeenCalled()
  })

  it('logs the states on either side of the update flush and protects a subsequent edit', async () => {
    const current = makeCreditMemoEntity({ reason: 'At prepare', updatedAt: new Date(BEFORE_UPDATED_AT) })
    const { em, ctx } = makeHarness(current, { allowSnapshotRefresh: true })
    const handler = getHandler()
    const input = {
      id: CREDIT_MEMO_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      reason: 'Our update',
    }

    const prepared = await handler.prepare?.(input, ctx)
    current.reason = 'Committed before our update'
    em.flush.mockImplementation(async () => {
      if (current.reason === input.reason) current.updatedAt = new Date(AFTER_UPDATED_AT)
    })
    const result = await handler.execute(input, ctx)
    expect(result).toStrictEqual({ creditMemoId: CREDIT_MEMO_ID })
    expect(em.findOne.mock.calls.map(([, , options]) => options)).toEqual([
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { refresh: true },
    ])
    expect(em.commit).toHaveBeenCalledTimes(1)

    current.reason = 'Committed after our update'
    current.updatedAt = new Date(LATER_UPDATED_AT)
    const after = await handler.captureAfter?.(input, result, ctx)
    const log = await handler.buildLog?.({ input, result, ctx, snapshots: { ...prepared, after } })
    expect(log?.changes).toEqual({ reason: { from: 'Committed before our update', to: 'Our update' } })
    expect(log?.payload).toBeUndefined()
    const logEntry = JSON.parse(JSON.stringify({
      snapshotBefore: log?.snapshotBefore,
      snapshotAfter: log?.snapshotAfter,
    }))
    expect(logEntry).toMatchObject({
      snapshotBefore: { creditMemo: { reason: 'Committed before our update', updatedAt: BEFORE_UPDATED_AT } },
      snapshotAfter: { creditMemo: { reason: 'Our update', updatedAt: AFTER_UPDATED_AT } },
    })

    em.flush.mockClear()
    await expect(handler.undo!({ input, ctx, logEntry })).rejects.toMatchObject({ status: 409 })
    expect(current.reason).toBe('Committed after our update')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })
})

/** @jest-environment node */

/**
 * Delete undo preserves retained billing lines when older snapshots omit
 * the line kind or service ID.
 */

import { LockMode } from '@mikro-orm/core'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesCreditMemo, SalesInvoice } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async () => null),
}))

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function buildCtx() {
  const created: Array<{ entity: string; data: Record<string, unknown> }> = []
  const em: Record<string, unknown> = {
    create: jest.fn((entity: { name?: string }, data: Record<string, unknown>) => {
      created.push({ entity: entity?.name ?? '', data })
      return { ...data }
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (run: (tx: typeof em) => Promise<unknown>) => run(em))
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({ em: asValue(em), dataEngine: asValue({ markOrmEntityChange: jest.fn() }) })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }
  return { ctx, created, em }
}

const legacyLine = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  orderLineId: null,
  lineNumber: 1,
  name: 'Refunded widget',
  sku: null,
  description: null,
  quantity: '1',
  quantityUnit: null,
  normalizedQuantity: '1',
  normalizedUnit: null,
  uomSnapshot: null,
  currencyCode: 'USD',
  unitPriceNet: '10',
  unitPriceGross: '10',
  discountAmount: '0',
  discountPercent: '0',
  taxRate: '0',
  taxAmount: '0',
  totalNetAmount: '10',
  totalGrossAmount: '10',
  metadata: null,
}

const documentTotals = {
  organizationId: ORG_ID,
  tenantId: TENANT_ID,
  orderId: null,
  statusEntryId: null,
  status: null,
  issueDate: '2026-01-01T00:00:00.000Z',
  currencyCode: 'USD',
  subtotalNetAmount: '10',
  subtotalGrossAmount: '10',
  taxTotalAmount: '0',
  grandTotalNetAmount: '10',
  grandTotalGrossAmount: '10',
  metadata: null,
  customFieldSetId: null,
  customFields: null,
}

describe('credit memo and invoice delete undo with legacy line snapshots', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  it('preserves retained credit memo lines when the snapshot has no line kind', async () => {
    const handler = commandRegistry.get('sales.credit_memos.delete')
    expect(handler?.undo).toBeTruthy()
    const { ctx, created, em } = buildCtx()
    const before = {
      creditMemo: {
        ...documentTotals,
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        creditMemoNumber: 'CM-1',
        invoiceId: null,
        reason: null,
      },
      lines: [legacyLine],
    }

    const retainedLine = { ...legacyLine, kind: 'product', serviceId: null }
    const retained = { ...before.creditMemo, deletedAt: new Date(), lines: [retainedLine] }
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(retained)

    await handler!.undo!({
      input: { id: before.creditMemo.id, organizationId: ORG_ID, tenantId: TENANT_ID },
      ctx,
      logEntry: { commandPayload: { undo: { before } } },
    })

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      SalesCreditMemo,
      { id: before.creditMemo.id, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: { $ne: null } },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(retained.deletedAt).toBeNull()
    expect(retained.lines).toEqual([retainedLine])
    expect(created).toHaveLength(0)
  })

  it('restores the retained invoice when its snapshot omits line service IDs', async () => {
    const handler = commandRegistry.get('sales.invoices.delete')
    expect(handler?.undo).toBeTruthy()
    const { ctx, created, em } = buildCtx()
    const before = {
      invoice: {
        ...documentTotals,
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        invoiceNumber: 'INV-1',
        dueDate: null,
        discountTotalAmount: '0',
        paidTotalAmount: '0',
        outstandingAmount: '10',
      },
      lines: [{ ...legacyLine, kind: 'product' }],
    }

    const retained = { ...before.invoice, deletedAt: new Date(), lines: [{ ...before.lines[0], serviceId: null }] }
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(retained)

    await handler!.undo!({
      input: { id: before.invoice.id, organizationId: ORG_ID, tenantId: TENANT_ID },
      ctx,
      logEntry: { commandPayload: { undo: { before } } },
    })

    expect(findOneWithDecryption).toHaveBeenCalledWith(em, SalesInvoice, {
      id: before.invoice.id,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: { $ne: null },
    }, {}, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(retained.deletedAt).toBeNull()
    expect(retained.lines).toEqual([{ ...legacyLine, kind: 'product', serviceId: null }])
    expect(created).toHaveLength(0)
    expect(em.flush).toHaveBeenCalled()
  })
})

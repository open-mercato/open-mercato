import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import {
  runCommandInterceptorsBefore,
  runCommandInterceptorsBeforeUndo,
} from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import { SalesInvoice } from '@open-mercato/core/modules/sales/data/entities'
import { SalesInvoiceGlPosting } from '../../data/entities'

type Row = Record<string, unknown>
const store = new Map<unknown, Row[]>()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, entity: unknown, where: Row) =>
    (store.get(entity) ?? []).find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import { changedPostedInvoiceFields, interceptors } from '../interceptors'

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const POSTED = '11111111-1111-4111-8111-111111111111'
const UNPOSTED = '11111111-1111-4111-8111-111111111112'
const ORDER = '77777777-7777-4777-8777-777777777777'

const storedInvoice = {
  id: POSTED,
  tenantId: TENANT,
  organizationId: ORG,
  invoiceNumber: 'FV/1',
  currencyCode: 'PLN',
  issueDate: new Date('2026-11-30T00:00:00.000Z'),
  order: { id: ORDER },
  subtotalNetAmount: '200.0000',
  subtotalGrossAmount: '246.0000',
  discountTotalAmount: '0',
  taxTotalAmount: '46.0000',
  grandTotalNetAmount: '200.0000',
  grandTotalGrossAmount: '246.0000',
}

function context(commandId: string): CommandInterceptorContext {
  return {
    commandId,
    auth: { sub: 'user-without-module-features', tenantId: TENANT, orgId: ORG } as CommandInterceptorContext['auth'],
    selectedOrganizationId: ORG,
    container: { resolve: () => ({ fork: () => ({}) }) } as unknown as CommandInterceptorContext['container'],
  }
}

async function update(input: Row) {
  return runCommandInterceptorsBefore(interceptors, 'sales.invoices.update', input, context('sales.invoices.update'), [])
}

beforeEach(() => {
  store.clear()
  store.set(SalesInvoiceGlPosting, [{ salesInvoiceId: POSTED, tenantId: TENANT, organizationId: ORG }])
  store.set(SalesInvoice, [storedInvoice])
})

describe('posted invoice guard', () => {
  it('declares no features and targets every sales invoice command', () => {
    expect(interceptors).toHaveLength(1)
    expect(interceptors[0].features).toBeUndefined()
    expect(interceptors[0].targetCommand).toBe('sales.invoices.*')
  })

  it('refuses a line replacement and real changes of the posting fields, for a user without module features', async () => {
    const cases: Array<[Row, string]> = [
      [{ replaceLines: true, lines: [] }, 'lines'],
      [{ grandTotalGrossAmount: 300, grandTotalGrossAmountExact: '300' }, 'grandTotalGrossAmount'],
      [{ taxTotalAmountExact: '46.0001' }, 'taxTotalAmount'],
      [{ currencyCode: 'EUR' }, 'currencyCode'],
      [{ issueDate: '2026-12-01T00:00:00.000Z' }, 'issueDate'],
      [{ invoiceNumber: 'FV/2' }, 'invoiceNumber'],
      [{ orderId: null }, 'orderId'],
    ]
    for (const [change, field] of cases) {
      const result = await update({ id: POSTED, ...change })
      expect(result.ok).toBe(false)
      expect(result.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED', fields: [field] }) })
    }
  })

  it('lets through fields the journal entry does not use and unchanged values', async () => {
    const allowed: Row[] = [
      { dueDate: '2027-01-15' },
      { statusEntryId: '88888888-8888-4888-8888-888888888888' },
      { metadata: { note: 'paid by transfer' } },
      { paidTotalAmountExact: '100', outstandingAmountExact: '146' },
      { lines: [{ name: 'ignored on main' }] },
      { grandTotalGrossAmount: 246, grandTotalGrossAmountExact: '246.0000', currencyCode: 'PLN', issueDate: '2026-11-30T00:00:00.000Z', invoiceNumber: 'FV/1', orderId: ORDER },
    ]
    for (const change of allowed) {
      expect((await update({ id: POSTED, ...change })).ok).toBe(true)
    }
  })

  it('refuses deleting a posted invoice and lets unposted invoices change freely', async () => {
    const deleted = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.delete', { id: POSTED }, context('sales.invoices.delete'), [])
    expect(deleted.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED' }) })
    expect((await update({ id: UNPOSTED, replaceLines: true, grandTotalGrossAmountExact: '1' })).ok).toBe(true)
    const created = await runCommandInterceptorsBefore(interceptors, 'sales.invoices.create', { lines: [] }, context('sales.invoices.create'), [])
    expect(created.ok).toBe(true)
  })

  it('refuses the undo of a create on a posted invoice', async () => {
    const result = await runCommandInterceptorsBeforeUndo(
      interceptors,
      'sales.invoices.create',
      { input: {}, logEntry: { resourceId: POSTED }, undoToken: 't' },
      context('sales.invoices.create'),
      [],
    )
    expect(result.error).toMatchObject({ status: 409, body: expect.objectContaining({ code: 'INVOICE_POSTED' }) })
  })

  it('refuses the undo of an update that would restore other posting values, allows one that would not', async () => {
    const undoOf = (before: Row) =>
      runCommandInterceptorsBeforeUndo(
        interceptors,
        'sales.invoices.update',
        { input: { id: POSTED }, logEntry: { resourceId: POSTED, commandPayload: { undo: { before: { invoice: before } } } }, undoToken: 't' },
        context('sales.invoices.update'),
        [],
      )
    const prePosting = await undoOf({ ...storedInvoice, grandTotalGrossAmount: '100.0000', order: undefined, orderId: ORDER })
    expect(prePosting.error).toMatchObject({ status: 409, body: expect.objectContaining({ fields: ['grandTotalGrossAmount'] }) })
    const dueDateOnly = await undoOf({ ...storedInvoice, order: undefined, orderId: ORDER, dueDate: '2027-01-01' })
    expect(dueDateOnly.ok).toBe(true)
  })
})

describe('changedPostedInvoiceFields', () => {
  it('compares amounts as exact decimals and prefers the exact field', () => {
    expect(changedPostedInvoiceFields({ grandTotalGrossAmountExact: '246', grandTotalGrossAmount: 246 }, storedInvoice)).toEqual([])
    expect(changedPostedInvoiceFields({ grandTotalGrossAmountExact: '246.00001' }, storedInvoice)).toEqual(['grandTotalGrossAmount'])
  })
})

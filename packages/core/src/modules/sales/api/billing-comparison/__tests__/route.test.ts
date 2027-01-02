import { GET, POST, metadata, openApi } from '../route'
import { decryptWithAesGcm, encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOrderRecurrence } from '../../../lib/recurrenceStore'
import { E } from '#generated/entities.ids.generated'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import type { Module } from '@open-mercato/shared/modules/registry'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/access/route', () => ({ resolveRouteRecordReadGuard: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/audit_logs/data/entities', () => ({ ActionLog: class ActionLog {} }))
jest.mock('../../../data/entities', () => ({
  SalesOrder: class SalesOrder {},
  SalesOrderLine: class SalesOrderLine {},
}))
jest.mock('../../../lib/recurrenceStore', () => ({ findOrderRecurrence: jest.fn() }))

const tenantId = '1e4e29dd-5f6e-4ef1-9268-63bbdf7d1b8a'
const organizationId = 'ae877040-1657-4d5c-ab19-97f84d3d5fdc'
const orderId = '8e6c34d8-4202-4de3-9177-e1cdbac2227b'
const quoteId = 'f75493bb-b2c9-4e90-8d29-2a07e99a3634'
const lineId = '16238fd9-f5b0-4ba1-a2c5-9dca4ef2a840'
const logId = '6b5f688c-f5a7-4ebc-a0fb-656ecdbe3ec4'

const order = { id: orderId, tenantId, organizationId, currencyCode: 'USD', discountTotalAmount: '0' }
const line = { id: lineId, lineNumber: 1, name: 'Support package', quantity: '2', currencyCode: 'USD', unitPriceNet: '42.10', discountAmount: '0' }
const audit = {
  quote: { ...order, id: quoteId, comments: 'Private quote note' },
  lines: [line],
  recurrence: null,
}
const money = (amount: string) => ({ amount, currencyCode: 'USD' })
const signed = {
  currencyCode: 'USD',
  discountTotal: money('0'),
  recurrence: null,
  lines: [{ lineNumber: 1, name: line.name, quantity: '2', unitPrice: money('42.1'), discount: money('0') }],
}

type StoredLog = {
  id: string
  tenantId: string
  organizationId: string
  resourceKind: string
  resourceId: string
  commandId: string
  executionState: string
  deletedAt: null
  createdAt: Date
}

const dek = generateDek()
const sealed = (value: string) => encryptWithAesGcm(value, dek).value
const storedLog = (id: string, commandId: string, minute: number): StoredLog => ({
  id,
  tenantId,
  organizationId,
  resourceKind: 'sales.order',
  resourceId: orderId,
  commandId: sealed(commandId),
  executionState: 'done',
  deletedAt: null,
  createdAt: new Date(Date.UTC(2026, 11, 1, 10, minute)),
})
let actionLogs: StoredLog[] = []

function matchesStored(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$or') return (expected as Record<string, unknown>[]).some((branch) => matchesStored(row, branch))
    const actual = row[key]
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && '$gt' in expected) {
      const bound = (expected as { $gt: Date | string }).$gt
      return bound instanceof Date ? (actual as Date).getTime() > bound.getTime() : String(actual) > bound
    }
    if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
    return actual === expected
  })
}

function queryStoredLogs(where: Record<string, unknown>, limit?: number) {
  return actionLogs
    .filter((row) => matchesStored(row, where))
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id))
    .slice(0, limit)
}

const findOne = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => queryStoredLogs(where, 1)[0] ?? null)
const findResourceHistoryById = jest.fn()
const canRead = jest.fn()
const readRows = jest.fn()
const userHasAllFeatures = jest.fn()

function request(data: unknown = { orderId, signed }) {
  return new Request('http://localhost/api/sales/billing-comparison', { method: 'POST', body: JSON.stringify(data) })
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue({ tenantId, orgId: organizationId, sub: 'authorized' } as never)
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
    selectedId: organizationId, filterIds: [organizationId],
  } as never)
  jest.mocked(findOneWithDecryption).mockResolvedValue(order as never)
  actionLogs = [
    storedLog('11111111-1111-4111-8111-111111111111', 'sales.orders.update', 5),
    storedLog(logId, 'sales.quotes.convert_to_order', 0),
  ]
  jest.mocked(findWithDecryption).mockImplementation((async (_em: unknown, entity: unknown, where: Record<string, unknown>, options?: { limit?: number }) => {
    if (entity !== ActionLog) return [{ ...line, quantity: '3' }]
    return queryStoredLogs(where, options?.limit).map((row) => ({ ...row, commandId: decryptWithAesGcm(row.commandId, dek) }))
  }) as never)
  jest.mocked(findOrderRecurrence).mockResolvedValue(null)
  findOne.mockImplementation(async (_entity, where) => queryStoredLogs(where, 1)[0] ?? null)
  findResourceHistoryById.mockResolvedValue({ snapshotBefore: audit })
  canRead.mockResolvedValue(true)
  readRows.mockImplementation(async (_entity, records) => records)
  userHasAllFeatures.mockResolvedValue(true)
  jest.mocked(resolveRouteRecordReadGuard).mockReturnValue({
    canRead,
    readRows,
    projectRecord: async (_entity, record) => record,
  } as never)

  const transaction = { findOne }
  const services: Record<string, unknown> = {
    em: { fork: () => ({
      transactional: <T,>(run: (em: typeof transaction) => Promise<T>) => run(transaction),
    }) },
    actionLogService: { findResourceHistoryById },
    rbacService: { userHasAllFeatures },
    currencyPrecisionService: { getCurrency: ({ code }: { code: string }) => ({ code, decimalPlaces: 2, symbol: null }) },
  }
  jest.mocked(createRequestContainer).mockResolvedValue({ resolve: (name: string) => services[name] } as never)
})

it('reads the exact scoped conversion and compares the three quantities without returning raw history', async () => {
  const response = await POST(request())
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual({
    status: 'compared',
    differences: [{ field: 'quantity', lineNumber: 1, quote: '2', signed: '2', billing: '3' }],
  })
  expect(findOneWithDecryption).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
    id: orderId, tenantId, organizationId: { $in: [organizationId] }, deletedAt: null,
  }, expect.anything(), expect.anything())
  expect(findWithDecryption).toHaveBeenCalledWith(expect.anything(), ActionLog, expect.objectContaining({
    tenantId, organizationId, resourceKind: 'sales.order', resourceId: orderId, executionState: 'done',
  }), expect.anything(), { tenantId, organizationId })
  expect(findResourceHistoryById).toHaveBeenCalledWith({
    tenantId, organization: { mode: 'exact', organizationId }, resourceKind: 'sales.order', resourceId: orderId,
  }, logId)
  expect(canRead.mock.calls).toEqual([
    [E.sales.sales_order, orderId, { tenantId, organizationId }],
    [E.sales.sales_quote, quoteId, { tenantId, organizationId }],
  ])
})

it('finds the conversion when the audit command id is encrypted at rest', async () => {
  expect(actionLogs.every((row) => !row.commandId.includes('sales.'))).toBe(true)
  const response = await POST(request())
  expect(await response.json()).toMatchObject({ status: 'compared' })
  expect(findResourceHistoryById).toHaveBeenCalledWith(expect.anything(), logId)
  const actionLogQueries = jest.mocked(findWithDecryption).mock.calls.filter(([, entity]) => entity === ActionLog)
  expect(actionLogQueries.every(([, , where]) => !('commandId' in (where as object)))).toBe(true)
})

it('pages past later audit entries to the conversion', async () => {
  actionLogs = [
    ...Array.from({ length: 60 }, (_, index) => storedLog(
      `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, 'sales.orders.update', index,
    )),
    storedLog(logId, 'sales.quotes.convert_to_order', 61),
  ]
  expect(await (await POST(request())).json()).toMatchObject({ status: 'compared' })
  expect(findResourceHistoryById).toHaveBeenCalledWith(expect.anything(), logId)
})

it('does not read audit history without both sales permissions or access to the order', async () => {
  userHasAllFeatures.mockResolvedValueOnce(false)
  expect((await POST(request())).status).toBe(403)
  canRead.mockResolvedValueOnce(false)
  expect((await POST(request())).status).toBe(404)
  expect(findResourceHistoryById).not.toHaveBeenCalled()
})

it('reports denied, missing, and scope-mismatched quotes as unavailable', async () => {
  canRead.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await (await POST(request())).json()).toEqual({ status: 'quote_unavailable' })
  actionLogs = actionLogs.filter((row) => row.id !== logId)
  expect(await (await POST(request())).json()).toEqual({ status: 'quote_unavailable' })
  actionLogs = [storedLog(logId, 'sales.quotes.convert_to_order', 0)]
  findResourceHistoryById.mockResolvedValueOnce({ snapshotBefore: { ...audit, quote: { ...audit.quote, organizationId: orderId } } })
  expect(await (await POST(request())).json()).toEqual({ status: 'quote_unavailable' })
})

it('does not treat omitted or inaccessible lines as matching terms', async () => {
  readRows.mockResolvedValueOnce([])
  expect(await (await POST(request())).json()).toEqual({ status: 'terms_unavailable' })
})

it('rejects invalid signed terms before reading the order', async () => {
  expect((await POST(request({ orderId, signed: { ...signed, lines: [] } }))).status).toBe(400)
  const negative = await POST(request({ orderId, signed: { ...signed, lines: [{ ...signed.lines[0], quantity: '-2' }] } }))
  expect(negative.status).toBe(400)
  expect(await negative.json()).toEqual({ code: 'invalid_signed_terms' })
  expect(findOneWithDecryption).not.toHaveBeenCalled()
})

it('previews only permitted line references without accepting signed data', async () => {
  const response = await GET(new Request(`http://localhost/api/sales/billing-comparison?orderId=${orderId}`))
  expect(await response.json()).toEqual({
    status: 'ready', quote: [{ lineNumber: 1, name: line.name }], billing: [{ lineNumber: 1, name: line.name }],
  })
})

it('generates request and response documentation for both operations', () => {
  const salesModule: Module = {
    id: 'sales',
    apis: [{ path: '/sales/billing-comparison', metadata, handlers: { GET, POST }, docs: openApi }],
  }
  const doc = buildOpenApiDocument([salesModule])
  const route = doc.paths['/sales/billing-comparison']
  expect(route?.get).toMatchObject({
    parameters: [expect.objectContaining({ name: 'orderId', in: 'query', required: true })],
    responses: { 200: { content: { 'application/json': { schema: { oneOf: expect.any(Array) } } } } },
  })
  expect(route?.post).toMatchObject({
    requestBody: { content: { 'application/json': { schema: { properties: { signed: expect.any(Object) } } } } },
  })
})

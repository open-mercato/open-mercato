/** @jest-environment node */

import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { POST, metadata } from '../prices/batch/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrg = '22222222-2222-4222-8222-222222222222'
const selectedOrg = '33333333-3333-4333-8333-333333333333'
const productId = '44444444-4444-4444-8444-444444444444'
const priceKindId = '55555555-5555-4555-8555-555555555555'
const priceId = '66666666-6666-4666-8666-666666666666'
const deleteId = '77777777-7777-4777-8777-777777777777'
const operationId = '88888888-8888-4888-8888-888888888888'
const expectedUpdatedAt = '2026-12-22T09:00:00.000Z'
const updatedAt = '2026-12-22T10:00:00.000Z'

const mockExecute = jest.fn()
const mockAfterSuccess = jest.fn()
const mockTimeline: string[] = []
const mockEm = { fork: jest.fn(() => ({})) }

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => key === 'em' ? mockEm : { execute: mockExecute },
  }),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/commands/transaction-lifetime', () => ({
  getTransactionLifetime: () => ({}),
}))
jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => Promise<void>>) => {
    mockTimeline.push('begin')
    try {
      for (const phase of phases) await phase()
      mockTimeline.push('commit')
    } catch (error) {
      mockTimeline.push('rollback')
      throw error
    }
  },
}))

const context = { auth: { sub: 'staff-1', tenantId, orgId: homeOrg } }
const createFields = { productId, priceKindId, currencyCode: 'USD', unitPriceNet: '20.123456' }
const updateFields = { id: priceId, expectedUpdatedAt, unitPriceNet: '30.55' }

function post(body: unknown, handlerContext: Parameters<typeof POST>[1] = context) {
  return POST(new Request('http://localhost/api/catalog/prices/batch', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [OPTIMISTIC_LOCK_HEADER_NAME]: 'parent-version',
    },
    body: JSON.stringify(body),
  }), handlerContext)
}

beforeEach(() => {
  jest.resetAllMocks()
  mockTimeline.length = 0
  mockEm.fork.mockReturnValue({})
  jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
    selectedId: selectedOrg,
    filterIds: [selectedOrg],
    allowedIds: [homeOrg, selectedOrg],
    tenantId,
  })
  mockAfterSuccess.mockImplementation(async () => { mockTimeline.push('afterSuccess') })
  jest.mocked(runRouteMutationGuards).mockResolvedValue({
    ok: true, runAfterSuccess: mockAfterSuccess,
  })
  mockExecute.mockResolvedValue({
    result: { priceId, updatedAt },
    logEntry: { id: operationId, commandId: 'catalog.prices.update', undoToken: 'undo', createdAt: new Date(updatedAt) },
  })
})

it('requires authentication and the existing pricing management feature', async () => {
  expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['catalog.pricing.manage'] })
  expect((await post({ upserts: [createFields] }, { auth: null })).status).toBe(401)
  expect(mockExecute).not.toHaveBeenCalled()
})

it('rejects invalid envelopes before any row runs', async () => {
  for (const body of [
    {},
    { upserts: Array.from({ length: 50 }, () => createFields), deletes: [{ id: deleteId, expectedUpdatedAt }] },
    { upserts: [createFields, updateFields], deletes: [{ id: priceId, expectedUpdatedAt }] },
  ]) {
    expect((await post(body)).status).toBe(400)
  }
  expect(runRouteMutationGuards).not.toHaveBeenCalled()
  expect(mockExecute).not.toHaveBeenCalled()
})

it('uses independent transactions and reports ordered successes and failures', async () => {
  mockExecute
    .mockResolvedValueOnce({ result: { priceId, updatedAt } })
    .mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'record_modified',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: updatedAt,
      expectedUpdatedAt,
    }))
    .mockResolvedValueOnce({ result: { priceId: deleteId } })

  const response = await post({
    upserts: [createFields, { id: productId, unitPriceNet: 6 }, updateFields],
    deletes: [{ id: deleteId, expectedUpdatedAt }],
  })

  expect(response.status).toBe(200)
  expect((await response.json()).results).toEqual([
    { index: 0, action: 'create', id: priceId, ok: true, updatedAt },
    { index: 1, action: 'update', id: productId, ok: false, status: 400, error: 'Invalid input' },
    { index: 2, action: 'update', id: priceId, ok: false, status: 409, error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt: updatedAt, expectedUpdatedAt },
    { index: 0, action: 'delete', id: deleteId, ok: true, updatedAt: null },
  ])
  expect(mockTimeline).toEqual(['begin', 'commit', 'afterSuccess', 'begin', 'rollback', 'begin', 'commit', 'afterSuccess'])
  expect(mockExecute.mock.calls[0][1].ctx.request.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
  expect(mockExecute.mock.calls[1][1].ctx.request.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(expectedUpdatedAt)
  expect(mockExecute.mock.calls[1][1].ctx.organizationIds).toEqual([selectedOrg])
})

it('revalidates guard transformations, preserving exact amounts and custom fields', async () => {
  jest.mocked(runRouteMutationGuards).mockImplementationOnce(async ({ input }) => ({
    ok: true,
    modifiedPayload: { ...input.mutationPayload, customFields: { note: 'transformed' } },
    runAfterSuccess: mockAfterSuccess,
  })).mockImplementationOnce(async ({ input }) => ({
    ok: true,
    modifiedPayload: { ...input.mutationPayload, id: deleteId },
    runAfterSuccess: mockAfterSuccess,
  }))

  const response = await post({ upserts: [updateFields, { ...updateFields, id: productId }] })
  const { results } = await response.json()

  expect(results[0]).toMatchObject({ ok: true, operation: { id: operationId, undoToken: 'undo' } })
  expect(results[1]).toMatchObject({ ok: false, status: 400 })
  expect(mockExecute).toHaveBeenCalledTimes(1)
  expect(mockExecute.mock.calls[0][1].input).toMatchObject({
    id: priceId, unitPriceNet: 30.55, unitPriceNetExact: '30.55', customFields: { note: 'transformed' },
    tenantId, organizationId: selectedOrg,
  })
})

it('uses the verified home organization when no organization selection was requested', async () => {
  jest.mocked(resolveOrganizationScopeForRequest)
    .mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null, tenantId })
    .mockResolvedValueOnce({ selectedId: homeOrg, filterIds: [homeOrg], allowedIds: null, tenantId })

  const response = await post({ upserts: [createFields] })

  expect(response.status).toBe(200)
  expect(resolveOrganizationScopeForRequest).toHaveBeenLastCalledWith(expect.objectContaining({ selectedId: homeOrg }))
  expect(mockExecute.mock.calls[0][1].input).toMatchObject({ organizationId: homeOrg, tenantId })
  expect(mockExecute.mock.calls[0][1].ctx.organizationIds).toEqual([homeOrg])
})

it('preserves the custom field key/value array supported by single-price writes', async () => {
  const response = await post({
    upserts: [{ ...createFields, customFields: [{ key: 'note', value: 'imported' }] }],
  })

  expect(response.status).toBe(200)
  expect(mockExecute.mock.calls[0][1].input).toMatchObject({ customFields: { note: 'imported' } })
})

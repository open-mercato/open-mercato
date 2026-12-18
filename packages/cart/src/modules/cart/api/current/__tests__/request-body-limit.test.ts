/** @jest-environment node */
import { POST as createCart } from '../route'
import { POST as addLine } from '../lines/route'
import { POST as bulkAdd } from '../lines/bulk/route'
import { PATCH as updateLine } from '../lines/[lineId]/route'
import { POST as applyPromotion } from '../promotions/route'
import { POST as mergeCart } from '../merge/route'
import { POST as undoMerge } from '../undo-merge/route'

const mockExecute = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute: mockExecute, fork: () => ({}) }) }),
}))
jest.mock('../../../lib/rateLimit', () => ({ enforceCartRateLimit: async () => null }))
jest.mock('../../../lib/currentCartRoute', () => {
  const actual = jest.requireActual('../../../lib/currentCartRoute')
  return {
    ...actual,
    resolveRouteContextOrError: async () => ({
      ok: true,
      routeContext: { tenantId: 'tenant-1', organizationId: 'org-1', storeId: 'store-1', channel: 'storefront' },
    }),
    buildCommandContext: () => ({}),
    resolveCurrentCart: async () => ({
      cart: { id: 'cart-1', updatedAt: new Date('2026-12-16T00:00:00.000Z') },
      priceChanges: [],
      versionBumpReason: null,
    }),
  }
})

const CART_REQUEST_BODY_MAX_BYTES = 1024 * 1024
const LINE_ID = '44444444-4444-4444-8444-444444444444'
const lineParams = { params: Promise.resolve({ lineId: LINE_ID }) }

function oversizedJson(): string {
  return JSON.stringify({ padding: 'x'.repeat(CART_REQUEST_BODY_MAX_BYTES + 1) })
}

function declaredLengthRequest(url: string, method: string, body: string): Request {
  return new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      'X-Cart-Token': 'test-token',
    },
    body,
  })
}

function streamedRequest(url: string, method: string, body: string): Request {
  const bytes = new TextEncoder().encode(body)
  const chunkSize = 64 * 1024
  let offset = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(bytes.subarray(offset, offset + chunkSize))
      offset += chunkSize
    },
  })
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Cart-Token': 'test-token' },
    body: stream,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
}

type Handler = (request: Request) => Promise<Response>

const routes: Array<{ name: string; url: string; method: string; handler: Handler }> = [
  { name: 'POST /api/cart/current', url: 'http://localhost/api/cart/current', method: 'POST', handler: createCart },
  { name: 'POST /api/cart/current/lines', url: 'http://localhost/api/cart/current/lines', method: 'POST', handler: addLine },
  { name: 'POST /api/cart/current/lines/bulk', url: 'http://localhost/api/cart/current/lines/bulk', method: 'POST', handler: bulkAdd },
  {
    name: 'PATCH /api/cart/current/lines/[lineId]',
    url: `http://localhost/api/cart/current/lines/${LINE_ID}`,
    method: 'PATCH',
    handler: (request) => updateLine(request, lineParams),
  },
  { name: 'POST /api/cart/current/promotions', url: 'http://localhost/api/cart/current/promotions', method: 'POST', handler: applyPromotion },
  { name: 'POST /api/cart/current/merge', url: 'http://localhost/api/cart/current/merge', method: 'POST', handler: mergeCart },
  { name: 'POST /api/cart/current/undo-merge', url: 'http://localhost/api/cart/current/undo-merge', method: 'POST', handler: undoMerge },
]

describe('AC-1: public cart routes refuse request bodies over the byte cap with 413', () => {
  beforeEach(() => mockExecute.mockClear())

  it.each(routes)('$name answers 413 for an oversized body with a declared Content-Length', async ({ url, method, handler }) => {
    const response = await handler(declaredLengthRequest(url, method, oversizedJson()))

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toMatchObject({ code: 'cart_payload_too_large' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it.each(routes)('$name answers 413 for an oversized streamed body without Content-Length', async ({ url, method, handler }) => {
    const response = await handler(streamedRequest(url, method, oversizedJson()))

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toMatchObject({ code: 'cart_payload_too_large' })
    expect(mockExecute).not.toHaveBeenCalled()
  })
})

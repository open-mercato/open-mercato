import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import type { Module, ModuleApiRouteFile } from '@open-mercato/shared/modules/registry'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { openApi as sessionsOpenApi } from '../route'
import { openApi as currentOpenApi } from '../current/route'
import { openApi as stepOpenApi } from '../current/step/route'
import { openApi as cancelOpenApi } from '../current/cancel/route'
import { openApi as detailOpenApi } from '../[id]/route'
import { openApi as deliveryOptionsOpenApi } from '../current/delivery-options/route'

type Operation = {
  responses: Record<string, {
    description?: string
    content?: Record<string, { schema?: Record<string, unknown> }>
  }>
}

function operationFor(openApi: OpenApiRouteDoc, path: string, method: 'GET' | 'POST' | 'PATCH'): Operation {
  const api: ModuleApiRouteFile = {
    path,
    handlers: { [method]: async () => new Response(null) },
    docs: openApi,
  }
  const checkoutModule: Module = { id: 'checkout', apis: [api] }
  const document = buildOpenApiDocument([checkoutModule])
  return document.paths[path]?.[method.toLowerCase() as 'get' | 'post' | 'patch'] as Operation
}

describe('checkout session buyer routes document their refusals', () => {
  it.each([
    { name: 'POST /sessions', doc: sessionsOpenApi, path: '/api/checkout/sessions', method: 'POST' as const, success: '201', extra: ['413', '422', '423'] },
    { name: 'PATCH /current', doc: currentOpenApi, path: '/api/checkout/sessions/current', method: 'PATCH' as const, success: '200', extra: [] },
    { name: 'POST /current/step', doc: stepOpenApi, path: '/api/checkout/sessions/current/step', method: 'POST' as const, success: '200', extra: ['422'] },
    { name: 'POST /current/cancel', doc: cancelOpenApi, path: '/api/checkout/sessions/current/cancel', method: 'POST' as const, success: '200', extra: [] },
  ])('$name lists 400, 404, 409, 429 and 503', ({ doc, path, method, success, extra }) => {
    const operation = operationFor(doc, path, method)
    for (const status of [success, '400', '404', '409', '429', '503', ...extra]) {
      expect(operation.responses[status]).toBeDefined()
    }
  })

  it('POST /sessions declares the payload_too_large schema for 413 responses', () => {
    const operation = operationFor(sessionsOpenApi, '/api/checkout/sessions', 'POST')
    expect(operation.responses['413']?.content?.['application/json']?.schema).toMatchObject({
      type: 'object',
      required: ['error'],
      properties: {
        error: { enum: ['payload_too_large'] },
      },
    })
  })

  it('GET /current lists 404, 429 and 503', () => {
    const operation = operationFor(currentOpenApi, '/api/checkout/sessions/current', 'GET')
    for (const status of ['200', '404', '429', '503']) expect(operation.responses[status]).toBeDefined()
  })

  it('GET /current/delivery-options lists 404, 422, 429 and 503', () => {
    const operation = operationFor(deliveryOptionsOpenApi, '/api/checkout/sessions/current/delivery-options', 'GET')
    for (const status of ['200', '404', '422', '429', '503']) expect(operation.responses[status]).toBeDefined()
  })

  it('the staff GETs list their refusals', () => {
    const listOperation = operationFor(sessionsOpenApi, '/api/checkout/sessions', 'GET')
    for (const status of ['200', '400', '401', '403']) expect(listOperation.responses[status]).toBeDefined()
    const detailOperation = operationFor(detailOpenApi, '/api/checkout/sessions/{id}', 'GET')
    for (const status of ['200', '401', '403', '404']) expect(detailOperation.responses[status]).toBeDefined()
  })
})

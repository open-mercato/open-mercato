import { buildOpenApiDocument } from '../../openapi/generator'
import type { Module, ModuleApiRouteFile } from '../../../modules/registry'
import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
  readPublicRequestText,
} from '../publicRequestBody'

function textRequest(body: string, headers?: HeadersInit): Request {
  return new Request('http://localhost', { method: 'POST', body, headers })
}

describe('public request body', () => {
  it('accepts UTF-8 text at the exact byte limit', async () => {
    await expect(readPublicRequestText(textRequest('é'), 2)).resolves.toBe('é')
  })

  it('enforces the actual byte limit without a declared length', async () => {
    await expect(readPublicRequestText(textRequest('é'), 1)).rejects.toBeInstanceOf(PublicRequestBodyTooLargeError)
  })

  it('enforces the declared byte limit before consuming the body', async () => {
    const request = textRequest('ok', { 'content-length': '2' })
    await expect(readPublicRequestText(request, 1)).rejects.toBeInstanceOf(PublicRequestBodyTooLargeError)
    expect(request.bodyUsed).toBe(false)
  })

  it('parses JSON with the same semantics as Request.json', async () => {
    await expect(readPublicRequestJson(textRequest('{"name":"Café"}'))).resolves.toEqual({ name: 'Café' })
    await expect(readPublicRequestJson(textRequest('{'))).rejects.toBeInstanceOf(SyntaxError)
  })

  it('emits concrete OpenAPI 413 schemas with payload_too_large and optional ok: false', () => {
    const apiError: ModuleApiRouteFile = {
      path: '/api/example/error-shape',
      handlers: { POST: async () => new Response(null) },
      docs: {
        summary: 'Error shape',
        methods: {
          POST: {
            errors: [{ status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema }],
          },
        },
      },
    }
    const apiOkError: ModuleApiRouteFile = {
      path: '/api/example/ok-error-shape',
      handlers: { POST: async () => new Response(null) },
      docs: {
        summary: 'Ok error shape',
        methods: {
          POST: {
            errors: [{ status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema }],
          },
        },
      },
    }
    const mod: Module = { id: 'example', apis: [apiError, apiOkError] }
    const doc = buildOpenApiDocument([mod])

    const error413 = doc.paths['/api/example/error-shape']?.post?.responses['413']?.content?.['application/json']?.schema as Record<string, unknown>
    expect(error413).toMatchObject({
      type: 'object',
      required: ['error'],
      properties: {
        error: { enum: ['payload_too_large'] },
      },
    })

    const okError413 = doc.paths['/api/example/ok-error-shape']?.post?.responses['413']?.content?.['application/json']?.schema as Record<string, unknown>
    expect(okError413).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['ok', 'error']),
      properties: {
        ok: { enum: [false] },
        error: { enum: ['payload_too_large'] },
      },
    })
  })
})

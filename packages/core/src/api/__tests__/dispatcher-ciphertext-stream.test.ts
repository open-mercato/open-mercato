/** @jest-environment node */
import { NextRequest, NextResponse } from 'next/server'
import { createApiDispatcher } from '../dispatcher'

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/auth/server')>(
    '@open-mercato/shared/lib/auth/server',
  )
  return {
    ...actual,
    resolveAuthFromRequestDetailed: jest.fn(async () => ({ auth: null, status: 'unauthenticated' })),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => null,
}))

jest.mock('@open-mercato/shared/modules/events', () => ({
  getGlobalEventBus: () => ({ emit: async () => undefined }),
}))

jest.mock('@open-mercato/shared/lib/runtime/request-gate', () => ({
  admitRequest: async () => ({ admitted: true }),
}))

jest.mock('@open-mercato/shared/lib/modules/resource-usage', () => ({
  withModuleResourceUsage: (_options: unknown, run: () => Promise<Response>) => run(),
}))

function createChunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(chunks[index++])
    },
  })
}

describe('API dispatcher streaming ciphertext guard', () => {
  it('rejects a >1 MiB multi-chunk JSON stream carrying embedded ciphertext without tee cancel deadlock', async () => {
    const handler = jest.fn(async () => NextResponse.json({ ok: true }))
    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [
        {
          moduleId: 'test',
          kind: 'route-file',
          path: '/test/echo',
          methods: ['POST'],
          load: async () => ({
            metadata: { POST: { requireAuth: false } },
            POST: handler,
          }),
        },
      ],
    })

    const encoder = new TextEncoder()
    const padChunk = encoder.encode(' '.repeat(64 * 1024))
    const chunks: Uint8Array[] = [encoder.encode('{"pad":"')]
    for (let i = 0; i < 18; i += 1) chunks.push(padChunk)
    chunks.push(encoder.encode('","note":"YWJjZGVmZ2hpamts:dGVzdA==:MTIzNDU2Nzg5MDEyMzQ1Ng==:v1","tail":"'))
    chunks.push(padChunk)
    chunks.push(encoder.encode('"}'))

    const req = new NextRequest('http://localhost/api/test/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: createChunkedStream(chunks),
      // @ts-expect-error duplex is required by Node fetch for streaming request bodies
      duplex: 'half',
    })

    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['test', 'echo'] }) })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'encrypted_payload_input_rejected' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('allows large multi-chunk multipart uploads to stream to the route handler without deadlocking after prefix scan', async () => {
    let receivedBytes = 0
    const handler = jest.fn(async (req: Request) => {
      const reader = req.body?.getReader()
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) receivedBytes += value.byteLength
        }
      }
      return NextResponse.json({ receivedBytes })
    })
    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [
        {
          moduleId: 'test',
          kind: 'route-file',
          path: '/test/upload',
          methods: ['POST'],
          load: async () => ({
            metadata: { POST: { requireAuth: false } },
            POST: handler,
          }),
        },
      ],
    })

    const chunk = new Uint8Array(32 * 1024).fill(65)
    const chunks = Array.from({ length: 6 }, () => chunk) // 192 KiB > 64 KiB prefix limit
    const req = new NextRequest('http://localhost/api/test/upload', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=----omtest' },
      body: createChunkedStream(chunks),
      // @ts-expect-error duplex is required by Node fetch for streaming request bodies
      duplex: 'half',
    })

    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['test', 'upload'] }) })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ receivedBytes: 192 * 1024 })
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

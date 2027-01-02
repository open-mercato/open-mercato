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

  it('allows large valid multi-chunk multipart uploads to stream to the route handler without deadlocking', async () => {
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
    const encoder = new TextEncoder()
    const separator = String.fromCharCode(13, 10)
    const prefix = encoder.encode([
      '------omtest',
      'Content-Disposition: form-data; name="upload"; filename="file.bin"',
      '',
      '',
    ].join(separator))
    const suffix = encoder.encode(`${separator}------omtest--${separator}`)
    const chunks = [prefix, ...Array.from({ length: 6 }, () => chunk), suffix]
    const totalBytes = chunks.reduce((total, entry) => total + entry.byteLength, 0)
    const req = new NextRequest('http://localhost/api/test/upload', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=----omtest' },
      body: createChunkedStream(chunks),
      // @ts-expect-error duplex is required by Node fetch for streaming request bodies
      duplex: 'half',
    })

    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['test', 'upload'] }) })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ receivedBytes: totalBytes })
    expect(handler).toHaveBeenCalledTimes(1)
  })
})


const ciphertext = 'YWJjZGVmZ2hpamts:dGVzdA==:MTIzNDU2Nzg5MDEyMzQ1Ng==:v1'

async function dispatchBody(
  handler: (request: NextRequest) => Promise<Response>,
  contentType: string,
  chunks: Uint8Array[],
): Promise<Response> {
  const dispatcher = createApiDispatcher({
    bootstrap: jest.fn(),
    apiRouteFacades: [{
      moduleId: 'test',
      kind: 'route-file',
      path: '/test/guarded',
      methods: ['POST'],
      load: async () => ({ metadata: { POST: { requireAuth: false } }, POST: handler }),
    }],
  })
  const request = new NextRequest('http://localhost/api/test/guarded', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: createChunkedStream(chunks),
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
  return dispatcher.POST(request, { params: Promise.resolve({ slug: ['test', 'guarded'] }) })
}

describe('API dispatcher decoded ciphertext boundaries', () => {
  it('rejects Unicode-escaped JSON strings split across body chunks', async () => {
    const handler = jest.fn(async () => NextResponse.json({ ok: true }))
    const encoded = JSON.stringify({ value: ciphertext }).replace(ciphertext, ciphertext.replace(/:/g, '\\u003a'))
    const encoder = new TextEncoder()
    const response = await dispatchBody(handler, 'application/json', [
      encoder.encode(encoded.slice(0, 29)),
      encoder.encode(encoded.slice(29)),
    ])
    expect(response.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects long envelopes split farther apart than the former overlap window', async () => {
    const handler = jest.fn(async () => NextResponse.json({ ok: true }))
    const encoded = JSON.stringify({ value: ciphertext.replace('dGVzdA==', 'A'.repeat(4096)) })
    const encoder = new TextEncoder()
    const response = await dispatchBody(handler, 'application/json', [
      encoder.encode(encoded.slice(0, 1200)),
      encoder.encode(encoded.slice(1200, 2400)),
      encoder.encode(encoded.slice(2400)),
    ])
    expect(response.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('validates decoded JSON read by a handler regardless of its content-type header', async () => {
    const persisted = jest.fn()
    const encoder = new TextEncoder()
    const response = await dispatchBody(async (request) => {
      const value: unknown = await request.json()
      persisted(value)
      return NextResponse.json({ ok: true })
    }, 'application/octet-stream', [encoder.encode(JSON.stringify({ value: ciphertext }))])
    expect(response.status).toBe(400)
    expect(persisted).not.toHaveBeenCalled()
  })

  it('rejects a later multipart text field after a large file without publishing parsed values', async () => {
    const persisted = jest.fn()
    const encoder = new TextEncoder()
    const boundary = 'MixedCaseBoundary'
    const metadata = JSON.stringify({ value: ciphertext }).replace(ciphertext, ciphertext.replace(/:/g, '\\u003a'))
    const response = await dispatchBody(async (request) => {
      const values = await request.formData()
      persisted(values.get('metadata'))
      return NextResponse.json({ ok: true })
    }, `multipart/form-data; boundary="${boundary}"`, [
      encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename="file.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      ...Array.from({ length: 20 }, () => new Uint8Array(64 * 1024).fill(65)),
      encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${metadata}\r\n--${boundary}--\r\n`),
    ])
    expect(response.status).toBe(400)
    expect(persisted).not.toHaveBeenCalled()
  })

  it('preserves native Request copies and allows ciphertext bytes in an uploaded file', async () => {
    const encoder = new TextEncoder()
    const boundary = 'NativeCopyBoundary'
    const response = await dispatchBody(async (request) => {
      expect(request).toBeInstanceOf(NextRequest)
      const copied = new Request(request)
      const values = await copied.formData()
      const file = values.get('upload')
      expect(file).toBeInstanceOf(Blob)
      expect(await (file as Blob).text()).toBe(ciphertext)
      expect(values.get('metadata')).toBe('ordinary text')
      return NextResponse.json({ ok: true })
    }, `multipart/form-data; boundary=${boundary}`, [
      encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename="file.txt"\r\n\r\n${ciphertext}\r\n--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\nordinary text\r\n--${boundary}--\r\n`),
    ])
    expect(response.status).toBe(200)
  })

  it('does not interpret filename-like text inside a field name as an uploaded file', async () => {
    const encoder = new TextEncoder()
    const boundary = 'FieldNameBoundary'
    const response = await dispatchBody(async (request) => {
      await request.formData()
      return NextResponse.json({ ok: true })
    }, `multipart/form-data; boundary=${boundary}`, [
      encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="metadata; filename=ordinary"\r\n\r\n${ciphertext}\r\n--${boundary}--\r\n`),
    ])
    expect(response.status).toBe(400)
  })

  it('returns the policy rejection even when a route catches the failed body read', async () => {
    const encoder = new TextEncoder()
    const boundary = 'CaughtErrorBoundary'
    const response = await dispatchBody(async (request) => {
      try {
        await request.formData()
      } catch {
        return NextResponse.json({ ignored: true })
      }
      return NextResponse.json({ ok: true })
    }, `multipart/form-data; boundary=${boundary}`, [
      encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${ciphertext}\r\n--${boundary}--\r\n`),
    ])
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'encrypted_payload_input_rejected' })
  })
})


describe('API dispatcher streaming guard regressions', () => {
  it('guards native Request copies of JSON bodies with an opaque content type', async () => {
    const persisted = jest.fn()
    const encoder = new TextEncoder()
    const response = await dispatchBody(async (request) => {
      const value: unknown = await new Request(request).json()
      persisted(value)
      return NextResponse.json({ ok: true })
    }, 'application/octet-stream', [encoder.encode(JSON.stringify({ value: ciphertext }))])
    expect(response.status).toBe(400)
    expect(persisted).not.toHaveBeenCalled()
  })

  it('handles multipart boundaries and suffixes split across individual bytes', async () => {
    const encoder = new TextEncoder()
    const boundary = 'SplitBoundary'
    const separator = String.fromCharCode(13, 10)
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="metadata"',
      '',
      'ordinary text',
      `--${boundary}--`,
      '',
    ].join(separator)
    const response = await dispatchBody(async (request) => {
      expect((await request.formData()).get('metadata')).toBe('ordinary text')
      return NextResponse.json({ ok: true })
    }, `multipart/form-data; boundary=${boundary}`, Array.from(encoder.encode(body), (byte) => new Uint8Array([byte])))
    expect(response.status).toBe(200)
  })

  it('bounds aggregate multipart text fields rather than only each individual field', async () => {
    const encoder = new TextEncoder()
    const boundary = 'BoundedFields'
    const separator = String.fromCharCode(13, 10)
    const field = (name: string) => encoder.encode([
      `--${boundary}`,
      `Content-Disposition: form-data; name="${name}"`,
      '',
      '',
    ].join(separator))
    const megabyte = new Uint8Array(1024 * 1024).fill(65)
    const response = await dispatchBody(async (request) => {
      await request.formData()
      return NextResponse.json({ ok: true })
    }, `multipart/form-data; boundary=${boundary}`, [
      field('first'), ...Array.from({ length: 9 }, () => megabyte), encoder.encode(separator),
      field('second'), ...Array.from({ length: 9 }, () => megabyte),
      encoder.encode(`${separator}--${boundary}--${separator}`),
    ])
    expect(response.status).toBe(413)
  })

  it('keeps large opaque binary bodies streaming without applying the JSON byte limit', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0)
    const response = await dispatchBody(async (request) => {
      const reader = new Request(request).body!.getReader()
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.byteLength
      }
      return NextResponse.json({ received })
    }, 'application/octet-stream', Array.from({ length: 18 }, () => chunk))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ received: 18 * 1024 * 1024 })
  })
})


it('rejects JSON disguised as multipart even through a native Request copy', async () => {
  const encoder = new TextEncoder()
  const persisted = jest.fn()
  const response = await dispatchBody(async (request) => {
    const value: unknown = await new Request(request).json()
    persisted(value)
    return NextResponse.json({ ok: true })
  }, 'multipart/form-data; boundary=DeclaredBoundary', [encoder.encode(JSON.stringify({ value: ciphertext }))])
  expect(response.status).toBe(400)
  expect(persisted).not.toHaveBeenCalled()
})


it('keeps large FLAC-prefixed opaque binary bodies outside JSON limits', async () => {
  const encoder = new TextEncoder()
  const chunk = new Uint8Array(1024 * 1024).fill(0)
  const response = await dispatchBody(async (request) => {
    const reader = new Request(request).body!.getReader()
    let received = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
    }
    return NextResponse.json({ received })
  }, 'application/octet-stream', [encoder.encode('fLaC'), ...Array.from({ length: 18 }, () => chunk)])
  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toEqual({ received: 4 + 18 * 1024 * 1024 })
})

it('accepts a standard empty multipart form', async () => {
  const encoder = new TextEncoder()
  const response = await dispatchBody(async (request) => {
    expect(Array.from((await request.formData()).entries())).toEqual([])
    return NextResponse.json({ ok: true })
  }, 'multipart/form-data; boundary=EmptyBoundary', [encoder.encode('--EmptyBoundary--' + String.fromCharCode(13, 10))])
  expect(response.status).toBe(200)
})

it('does not treat a closing delimiter inside disguised JSON as an empty form', async () => {
  const encoder = new TextEncoder()
  const persisted = jest.fn()
  const response = await dispatchBody(async (request) => {
    persisted(await new Request(request).json())
    return NextResponse.json({ ok: true })
  }, 'multipart/form-data; boundary=DeclaredBoundary', [
    encoder.encode(JSON.stringify({ value: ciphertext, marker: '--DeclaredBoundary--' })),
  ])
  expect(response.status).toBe(400)
  expect(persisted).not.toHaveBeenCalled()
})

describe('Next.js App Router Proxy NextRequest compatibility', () => {
  function wrapLikeNextAppRouteProxy(inner: NextRequest): NextRequest {
    const cloneSym = Symbol('next.clone')
    const handlers: ProxyHandler<NextRequest> = {
      get(target, prop) {
        if (prop === 'clone') {
          const cached = (target as unknown as Record<symbol, unknown>)[cloneSym]
          if (typeof cached === 'function') return cached
          const fn = () => new Proxy(target.clone(), handlers)
          ;(target as unknown as Record<symbol, unknown>)[cloneSym] = fn
          return fn
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }
    return new Proxy(inner, handlers)
  }

  it('handles JSON POST requests wrapped in Next.js App Router Proxy without clone recursion', async () => {
    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [{
        moduleId: 'test',
        kind: 'route-file',
        path: '/test/proxy-json',
        methods: ['POST'],
        load: async () => ({
          metadata: { POST: { requireAuth: false } },
          POST: async (req: NextRequest) => NextResponse.json({ echoed: await req.json() }),
        }),
      }],
    })
    const inner = new NextRequest('http://localhost/api/test/proxy-json', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    })
    const res = await dispatcher.POST(wrapLikeNextAppRouteProxy(inner), {
      params: Promise.resolve({ slug: ['test', 'proxy-json'] }),
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ echoed: { ok: true } })
  })

  it('handles multipart POST requests wrapped in Next.js App Router Proxy without private slot error', async () => {
    const boundary = 'ProxyMultipartBoundary'
    const dispatcher = createApiDispatcher({
      bootstrap: jest.fn(),
      apiRouteFacades: [{
        moduleId: 'test',
        kind: 'route-file',
        path: '/test/proxy-multipart',
        methods: ['POST'],
        load: async () => ({
          metadata: { POST: { requireAuth: false } },
          POST: async (req: NextRequest) => {
            const fd = await req.formData()
            return NextResponse.json({ note: fd.get('note') })
          },
        }),
      }],
    })
    const inner = new NextRequest('http://localhost/api/test/proxy-multipart', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}--\r\n`,
    })
    const res = await dispatcher.POST(wrapLikeNextAppRouteProxy(inner), {
      params: Promise.resolve({ slug: ['test', 'proxy-multipart'] }),
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ note: 'hello' })
  })
})

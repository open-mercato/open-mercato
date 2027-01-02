import { NextRequest, NextResponse } from 'next/server'
import { findApiRouteManifestMatch } from '@open-mercato/shared/modules/registry'
import { resolveAuthFromRequestDetailed } from '@open-mercato/shared/lib/auth/server'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE } from '@open-mercato/shared/lib/encryption/payloadGuard'
import { createApiDispatcher } from '../dispatcher'

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findApiRouteManifestMatch: jest.fn(),
  getApiRouteManifests: () => [],
  registerApiRouteManifests: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/auth/server')>(
    '@open-mercato/shared/lib/auth/server',
  )
  return {
    ...actual,
    resolveAuthFromRequestDetailed: jest.fn(),
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(),
}))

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

const dispatcher = createApiDispatcher({
  bootstrap: jest.fn(),
  apiRouteFacades: [],
})

describe('API dispatcher encrypted-envelope replay guard (#14953)', () => {
  const key = Buffer.alloc(32, 67).toString('base64')
  const copiedV1 = encryptWithAesGcm('Org A confidential description', key).raw
  const copiedV2 = encryptWithAesGcm('Org A confidential description', key, {
    version: 'v2',
    aad: { tenantId: 'tenant-1', entityId: 'customers:customer_entity', field: 'description', recordId: 'rec-org-a' },
  }).raw

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(resolveAuthFromRequestDetailed).mockResolvedValue({
      status: 'authenticated',
      auth: {
        sub: 'user-org-b',
        tenantId: 'tenant-1',
        orgId: 'org-b',
        email: 'attacker@org-b.example',
        roles: ['user'],
        isSuperAdmin: false,
      },
    } as never)
  })

  function mountRoute(
    method: 'POST' | 'PUT' | 'PATCH',
    path: string,
    handler: jest.Mock,
    requireAuth: boolean | 'customer' = true,
  ) {
    jest.mocked(findApiRouteManifestMatch).mockReturnValue({
      route: {
        path,
        moduleId: 'customers',
        kind: 'modern',
        load: async () => ({
          [method]: handler,
          metadata: { [method]: { requireAuth } },
        }),
      },
      params: {},
    } as never)
  }

  it.each([
    ['POST', copiedV1, 'legacy v1'],
    ['POST', copiedV2, 'AAD-bound v2'],
    ['PUT', copiedV1, 'legacy v1'],
    ['PATCH', copiedV2, 'AAD-bound v2'],
  ] as const)('rejects %s carrying a copied %s ciphertext with 400 before invoking the handler', async (method, ciphertext) => {
    const handler = jest.fn(async () => NextResponse.json({ ok: true }, { status: 201 }))
    mountRoute(method, '/customers/companies', handler)

    const req = new NextRequest('http://localhost/api/customers/companies', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Org B Co', description: ciphertext }),
    })

    const res = await dispatcher[method](req, { params: Promise.resolve({ slug: ['customers', 'companies'] }) })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      code: ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE,
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated portal signup attempts carrying a copied v1 ciphertext in displayName', async () => {
    const handler = jest.fn(async () => NextResponse.json({ ok: true }, { status: 202 }))
    mountRoute('POST', '/customer_accounts/signup', handler, false)

    const req = new NextRequest('http://localhost/api/customer_accounts/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'portal-attacker@example.com',
        displayName: `  ${copiedV1}  `,
        organizationId: 'org-b',
      }),
    })

    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['customer_accounts', 'signup'] }) })
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      code: ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE,
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects JSON unicode-escaped ciphertext smuggling before invoking the handler', async () => {
    const handler = jest.fn(async () => NextResponse.json({ ok: true }, { status: 201 }))
    mountRoute('POST', '/customers/companies', handler)
    const smuggled = copiedV1.replace(':v1', '\\u003av1')

    const req = new NextRequest('http://localhost/api/customers/companies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"displayName":"Org B Co","description":"${smuggled}"}`,
    })

    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['customers', 'companies'] }) })
    expect(res.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('passes normal write requests through with the request body stream intact', async () => {
    const handler = jest.fn(async (req: NextRequest) => {
      const parsed = await req.json()
      return NextResponse.json({ echoed: parsed }, { status: 201 })
    })
    mountRoute('POST', '/customers/companies', handler)

    const payload = { displayName: 'Legit Co', description: 'Normal description referencing https://api.example.com/v1' }
    const req = new NextRequest('http://localhost/api/customers/companies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    const res = await dispatcher.POST(req, { params: Promise.resolve({ slug: ['customers', 'companies'] }) })
    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toEqual({ echoed: payload })
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

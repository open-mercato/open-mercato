/** @jest-environment node */
import { GET, metadata } from '../route'

const mockRequireAdminContext = jest.fn()

jest.mock('../../helpers', () => ({
  requireAdminContext: (...args: unknown[]) => mockRequireAdminContext(...args),
  handleCheckoutRouteError: (err: unknown) => {
    const status = (err as { status?: number })?.status ?? 500
    return new Response(JSON.stringify({ error: (err as Error)?.message ?? 'error' }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  },
}))

describe('GET /api/checkout/legal-document-defaults', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const orgId = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('guards with checkout.create without requiring content ACL', () => {
    expect(metadata).toMatchObject({
      path: '/checkout/legal-document-defaults',
      GET: { requireAuth: true, requireFeatures: ['checkout.create'] },
    })
  })

  it('returns published tenant-scoped terms and privacy defaults', async () => {
    const resolveCurrentBatch = jest.fn(async (kinds: string[]) => kinds.map((kind) => ({
      id: kind === 'terms' ? '33333333-3333-4333-8333-333333333333' : '44444444-4444-4444-8444-444444444444',
      kind,
      version: 2,
      title: kind === 'terms' ? 'Terms v2' : 'Privacy v2',
      markdown: kind === 'terms' ? '# Terms' : '# Privacy',
      locale: 'en',
      contentHash: `sha256:${kind}`,
    })))
    mockRequireAdminContext.mockResolvedValueOnce({
      auth: { sub: 'u1', tenantId, orgId },
      container: {
        hasRegistration: (key: string) => key === 'legalDocumentService',
        resolve: () => ({ resolveCurrentBatch }),
      },
    })

    const res = await GET(new Request('http://localhost/api/checkout/legal-document-defaults?kinds=terms,privacy&locale=en'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(2)
    expect(body.items[0]).toMatchObject({ kind: 'terms', title: 'Terms v2', markdown: '# Terms' })
    expect(body.items[1]).toMatchObject({ kind: 'privacy', title: 'Privacy v2', markdown: '# Privacy' })
    expect(resolveCurrentBatch).toHaveBeenCalledTimes(1)
    expect(resolveCurrentBatch).toHaveBeenCalledWith(['terms', 'privacy'], { tenantId }, 'en')
  })

  it('returns empty items when content module is disabled or resolver throws', async () => {
    mockRequireAdminContext.mockResolvedValueOnce({
      auth: { sub: 'u1', tenantId, orgId },
      container: {
        hasRegistration: () => false,
        resolve: () => {
          throw new Error('not registered')
        },
      },
    })

    const res = await GET(new Request('http://localhost/api/checkout/legal-document-defaults'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ items: [] })

    mockRequireAdminContext.mockResolvedValueOnce({
      auth: { sub: 'u1', tenantId, orgId },
      container: {
        hasRegistration: () => true,
        resolve: () => ({
          resolveCurrentBatch: async () => {
            throw new Error('db down')
          },
        }),
      },
    })

    const resErr = await GET(new Request('http://localhost/api/checkout/legal-document-defaults'))
    expect(resErr.status).toBe(200)
    expect(await resErr.json()).toEqual({ items: [] })
  })
})

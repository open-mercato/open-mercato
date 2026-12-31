/** @jest-environment node */
import { GET } from '../domain-check'
import { computeDomainOriginProof, DOMAIN_CHECK_NONCE_HEADER } from '../../lib/domainOriginProof'

const mockIsAllowedForTls = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'domainMappingService') return { isAllowedForTls: mockIsAllowedForTls }
      throw new Error(`[internal] Unexpected DI key: ${key}`)
    },
  })),
}))

const TEST_SECRET = 'test-domain-check-secret-for-route-tests'
const TEST_NONCE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const originalSecret = process.env.DOMAIN_CHECK_SECRET
const originalOriginHeader = process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER

beforeEach(() => {
  jest.clearAllMocks()
  process.env.DOMAIN_CHECK_SECRET = TEST_SECRET
  delete process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER
  mockIsAllowedForTls.mockResolvedValue({ organizationId: 'org-1', status: 'verified' })
})

afterEach(() => {
  if (originalSecret === undefined) delete process.env.DOMAIN_CHECK_SECRET
  else process.env.DOMAIN_CHECK_SECRET = originalSecret
  if (originalOriginHeader === undefined) delete process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER
  else process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER = originalOriginHeader
})

describe('GET /api/customer_accounts/domain-check', () => {
  it('returns 503 without proof header when DOMAIN_CHECK_SECRET is unset', async () => {
    delete process.env.DOMAIN_CHECK_SECRET
    const res = await GET(new Request('https://platform.example.com/api/customer_accounts/domain-check', {
      headers: {
        'x-forwarded-host': 'shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(503)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
  })

  it.each([
    ['missing secret', undefined],
    ['wrong secret', 'wrong-secret'],
  ])('returns 403 without proof header for %s even with valid nonce', async (_label, supplied) => {
    const headers: Record<string, string> = {
      'x-forwarded-host': 'shop.example.com',
      [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
    }
    if (supplied !== undefined) headers['x-domain-check-secret'] = supplied
    const res = await GET(new Request('https://platform.example.com/api/customer_accounts/domain-check', { headers }))
    expect(res.status).toBe(403)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
    expect(mockIsAllowedForTls).not.toHaveBeenCalled()
  })

  it('returns 404 without proof header when hostname is not allowed for TLS', async () => {
    mockIsAllowedForTls.mockResolvedValue(null)
    const res = await GET(new Request('https://platform.example.com/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'pending.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(404)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
  })

  it('keeps ForwardAuth 200 contract without proof when no nonce header is supplied', async () => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'shop.example.com',
      },
    }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true })
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
  })

  it('returns nonce-bound HMAC proof and no-store cache header for matching X-Forwarded-Host', async () => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'Shop.Example.COM.',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBe(
      computeDomainOriginProof(TEST_SECRET, 'shop.example.com', TEST_NONCE),
    )
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it.each([
    ['too short', 'abcd'],
    ['uppercase hex', TEST_NONCE.toUpperCase()],
    ['non-hex characters', 'g'.repeat(64)],
  ])('omits proof header when nonce is %s', async (_label, nonce) => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: nonce,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
  })

  it('omits proof header when query host differs from X-Forwarded-Host (blocks cross-host relay)', async () => {
    const res = await GET(new Request('https://other.example.com/api/customer_accounts/domain-check?host=shop.example.com', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'other.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
  })

  it('signs proof when query host matches normalized X-Forwarded-Host', async () => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check?host=SHOP.EXAMPLE.COM.', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin-proof')).toBe(
      computeDomainOriginProof(TEST_SECRET, 'shop.example.com', TEST_NONCE),
    )
  })

  it('omits proof header when X-Forwarded-Host contains multiple comma-separated values', async () => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check?host=shop.example.com', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'other.example.com, shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
  })

  it('honors CUSTOMER_DOMAIN_ORIGIN_HEADER for both marker and proof headers', async () => {
    process.env.CUSTOMER_DOMAIN_ORIGIN_HEADER = 'X-Custom-Origin'
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-custom-origin')).toBe('1')
    expect(res.headers.get('x-custom-origin-proof')).toBe(
      computeDomainOriginProof(TEST_SECRET, 'shop.example.com', TEST_NONCE),
    )
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it.each([
    ['31 hex chars (below minimum)', 'a'.repeat(31), false],
    ['32 hex chars (minimum valid)', 'a'.repeat(32), true],
    ['128 hex chars (maximum valid)', 'f'.repeat(128), true],
    ['129 hex chars (above maximum)', 'f'.repeat(129), false],
  ])('enforces nonce length boundary for %s', async (_label, nonce, expectProof) => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: nonce,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin')).toBe('1')
    if (expectProof) {
      expect(res.headers.get('x-open-mercato-origin-proof')).toBe(
        computeDomainOriginProof(TEST_SECRET, 'shop.example.com', nonce),
      )
      expect(res.headers.get('cache-control')).toBe('no-store')
    } else {
      expect(res.headers.get('x-open-mercato-origin-proof')).toBeNull()
      expect(res.headers.get('cache-control')).toBeNull()
    }
  })

  it('normalizes X-Forwarded-Host port and whitespace when matching query host for proof signing', async () => {
    const res = await GET(new Request('https://app:3000/api/customer_accounts/domain-check?host=shop.example.com', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': '  SHOP.EXAMPLE.COM:443  ',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-open-mercato-origin-proof')).toBe(
      computeDomainOriginProof(TEST_SECRET, 'shop.example.com', TEST_NONCE),
    )
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('omits Cache-Control no-store on non-proof 200 and error responses', async () => {
    const noNonceRes = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': TEST_SECRET,
        'x-forwarded-host': 'shop.example.com',
      },
    }))
    expect(noNonceRes.status).toBe(200)
    expect(noNonceRes.headers.get('x-open-mercato-origin-proof')).toBeNull()
    expect(noNonceRes.headers.get('cache-control')).toBeNull()

    const forbiddenRes = await GET(new Request('https://app:3000/api/customer_accounts/domain-check', {
      headers: {
        'x-domain-check-secret': 'invalid-secret',
        'x-forwarded-host': 'shop.example.com',
        [DOMAIN_CHECK_NONCE_HEADER]: TEST_NONCE,
      },
    }))
    expect(forbiddenRes.status).toBe(403)
    expect(forbiddenRes.headers.get('x-open-mercato-origin-proof')).toBeNull()
    expect(forbiddenRes.headers.get('cache-control')).toBeNull()
  })
})

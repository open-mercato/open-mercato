/** @jest-environment node */
import { GET as getPublicQuote } from '@open-mercato/core/modules/sales/api/quotes/public/[token]/route'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const TOKEN = '00000000-0000-4000-8000-000000000001'
const TENANT_ID = '00000000-0000-4000-8000-00000000000a'
const ORGANIZATION_ID = '00000000-0000-4000-8000-00000000000b'

const quoteRecord = {
  id: 'quote-1',
  tenantId: TENANT_ID,
  organizationId: ORGANIZATION_ID,
  quoteNumber: 'SQ-1',
  currencyCode: 'EUR',
  status: 'sent',
  validFrom: null,
  validUntil: null,
  subtotalNetAmount: '0',
  subtotalGrossAmount: '0',
  discountTotalAmount: '0',
  taxTotalAmount: '0',
  grandTotalNetAmount: '0',
  grandTotalGrossAmount: '0',
}

type LookupResult = Record<string, unknown> | null

const lookups: { quote: () => LookupResult; organization: () => LookupResult } = {
  quote: () => ({ ...quoteRecord }),
  organization: () => ({ id: ORGANIZATION_ID, name: 'Acme Sales', logoPreserveAspectRatio: false }),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: { name?: string }) =>
    entity?.name === 'Organization' ? lookups.organization() : lookups.quote(),
  ),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../../lib/quoteViewTracking', () => ({
  ...jest.requireActual('../../lib/quoteViewTracking'),
  loadPublicViewTracking: jest.fn(async ({ controllerName }: { controllerName: string }) => ({
    mode: 'notice',
    controllerName,
    privacyPolicyUrl: null,
    retentionDays: 180,
    objected: false,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/lib/documentLogo', () => ({
  resolveDocumentLogoUrl: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'em' ? {} : null),
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

function requestFor(token: string) {
  return getPublicQuote(new Request(`http://localhost/api/sales/quotes/public/${token}`), {
    params: { token },
  })
}

beforeEach(() => {
  lookups.quote = () => ({ ...quoteRecord })
  lookups.organization = () => ({ id: ORGANIZATION_ID, name: 'Acme Sales', logoPreserveAspectRatio: false })
})

describe('public quote route — seller and caching', () => {
  it('reports the organization as the controller and keeps tracking on when the organization resolves', async () => {
    const response = await requestFor(TOKEN)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = await response.json()
    expect(body.seller.name).toBe('Acme Sales')
    expect(body.viewTracking).toMatchObject({ mode: 'notice', controllerName: 'Acme Sales' })
  })

  it('turns view tracking off when the organization cannot be resolved', async () => {
    lookups.organization = () => null
    const response = await requestFor(TOKEN)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.seller.name).toBe('')
    expect(body.viewTracking.mode).toBe('off')
  })

  it('turns view tracking off when the organization name is blank', async () => {
    lookups.organization = () => ({ id: ORGANIZATION_ID, name: '   ', logoPreserveAspectRatio: false })
    const body = await (await requestFor(TOKEN)).json()
    expect(body.seller.name).toBe('')
    expect(body.viewTracking.mode).toBe('off')
  })

  it('answers an encryption outage with a retryable 503 and no-store', async () => {
    lookups.quote = () => {
      throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    }
    const response = await requestFor(TOKEN)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'ENCRYPTION_UNAVAILABLE' }))
  })

  it('sends Cache-Control no-store on a 404', async () => {
    lookups.quote = () => null
    const response = await requestFor(TOKEN)
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('sends Cache-Control no-store on a malformed token', async () => {
    const response = await requestFor('not-a-uuid')
    expect(response.status).toBe(400)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('sends Cache-Control no-store when loading fails unexpectedly', async () => {
    lookups.quote = () => {
      throw new Error('[internal] database unavailable')
    }
    const response = await requestFor(TOKEN)
    expect(response.status).toBe(400)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })
})

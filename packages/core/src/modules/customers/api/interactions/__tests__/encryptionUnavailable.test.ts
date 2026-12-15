import {
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  PostgresIntrospector,
  DummyDriver,
  type CompiledQuery,
} from 'kysely'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const CIPHERTEXT = 'iv:payload:tag:v1'

function createKysely(): Kysely<any> {
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance: Kysely<any>) => new PostgresIntrospector(instance),
    },
  })
  ;(db.getExecutor() as any).executeQuery = async (compiledQuery: CompiledQuery) => {
    if (compiledQuery.sql.includes('customer_interactions')) {
      return { rows: [{ id: 'int-1', organization_id: orgId, title: CIPHERTEXT, status: 'planned' }] }
    }
    return { rows: [] }
  }
  return db
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => (token === 'em' ? { fork: () => ({ getKysely: () => createKysely(), find: async () => [] }) } : undefined),
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ tenantId, orgId, sub: null, isApiKey: true }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ filterIds: [orgId], selectedId: orgId }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => (key === 'api.errors.serviceUnavailable' ? 'Service temporarily unavailable' : fallback ?? key),
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/enricher-runner', () => ({
  applyResponseEnrichers: async (items: unknown[]) => ({ items }),
}))

const mockDecryptEntityPayload = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: () => ({
    isEnabled: () => true,
    getEncryptedFieldNames: async () => ['title'],
    decryptEntityPayload: (...args: unknown[]) => mockDecryptEntityPayload(...args),
  }),
}))

import { GET } from '../route'

function request(): Request {
  return new Request('http://localhost/api/customers/interactions?sortField=title')
}

describe('interactions list candidate decrypt during a key outage (D37)', () => {
  beforeEach(() => {
    mockDecryptEntityPayload.mockReset()
  })

  test('answers 503 ENCRYPTION_UNAVAILABLE with its Retry-After and never returns the stored ciphertext', async () => {
    mockDecryptEntityPayload.mockRejectedValue(new EncryptionUnavailableError({ retryAfterSeconds: 15 }))

    const res = await GET(request())
    const text = await res.text()

    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('15')
    expect(JSON.parse(text)).toEqual({ error: 'Service temporarily unavailable', code: 'ENCRYPTION_UNAVAILABLE' })
    expect(text).not.toContain(CIPHERTEXT)
  })

  test('keeps the row as stored when the candidate decrypt fails for another reason', async () => {
    mockDecryptEntityPayload.mockRejectedValueOnce(new Error('corrupt row'))
    mockDecryptEntityPayload.mockImplementation(async (_entityId: string, payload: Record<string, unknown>) => payload)

    const res = await GET(request())

    expect(res.status).toBe(200)
  })
})

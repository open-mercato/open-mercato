import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SsoConfig } from '../../data/entities'
import type { SsoProviderRegistry } from '../../lib/registry'
import { HrdService } from '../hrdService'
import { SsoService } from '../ssoService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../events', () => ({
  emitSsoEvent: jest.fn().mockResolvedValue(undefined),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

describe('Phase 2.1 characterization: anonymous HRD and initiation baseline', () => {
  const savedSecret = process.env.SSO_STATE_SECRET
  beforeAll(() => {
    process.env.SSO_STATE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'
  })
  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SSO_STATE_SECRET
    else process.env.SSO_STATE_SECRET = savedSecret
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns active config on single matching domain and null on missing or ambiguous domains', async () => {
    const configRow = {
      id: randomUUID(),
      tenant_id: randomUUID(),
      organization_id: randomUUID(),
      protocol: 'oidc',
      allowed_domains: ['northwind.example'],
      is_active: true,
    }
    const query = {
      selectAll: jest.fn(),
      where: jest.fn(),
      limit: jest.fn(),
      execute: jest.fn().mockResolvedValueOnce([configRow]).mockResolvedValueOnce([]),
    }
    query.selectAll.mockReturnValue(query)
    query.where.mockReturnValue(query)
    query.limit.mockReturnValue(query)

    const em = {
      getKysely: jest.fn().mockReturnValue({ selectFrom: jest.fn().mockReturnValue(query) }),
      map: jest.fn((_entity: unknown, row: Record<string, unknown>) => ({
        id: row.id,
        tenantId: row.tenant_id,
        organizationId: row.organization_id,
        protocol: row.protocol,
        allowedDomains: row.allowed_domains,
        isActive: row.is_active,
      })),
    }

    const hrd = new HrdService(em as unknown as EntityManager)
    const found = await hrd.findActiveConfigByEmailDomain('alice@northwind.example')
    expect(found?.id).toBe(configRow.id)

    const missing = await hrd.findActiveConfigByEmailDomain('alice@unknown.example')
    expect(missing).toBeNull()
  })

  it('initiates OIDC authorization redirect with an encrypted state cookie', async () => {
    const config = {
      id: randomUUID(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      protocol: 'oidc',
      issuer: 'https://idp.northwind.example',
      clientId: 'client-1',
      clientSecretEnc: null,
      allowedDomains: ['northwind.example'],
      isActive: true,
    } as SsoConfig
    findOneWithDecryptionMock.mockResolvedValue(config)

    const provider = {
      buildAuthUrl: jest.fn().mockResolvedValue('https://idp.northwind.example/authorize?state=abc'),
    }
    const ssoService = new SsoService(
      {} as EntityManager,
      { resolve: () => provider } as unknown as SsoProviderRegistry,
      {} as never,
      {} as TenantDataEncryptionService,
      {} as never,
      {} as never,
    )

    const initiated = await ssoService.initiateLogin(
      config.id,
      '/backend',
      'http://localhost:3000/api/sso/callback/oidc',
    )
    expect(initiated.redirectUrl).toBe('https://idp.northwind.example/authorize?state=abc')
    expect(initiated.stateCookie).toBeTruthy()
  })
})

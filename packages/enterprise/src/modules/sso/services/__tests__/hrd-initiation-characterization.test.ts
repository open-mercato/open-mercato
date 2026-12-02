import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SsoConfig } from '../../data/entities'
import type { SsoProviderRegistry } from '../../lib/registry'
import { HrdService } from '../hrdService'
import type { SsoDomainProofService } from '../ssoDomainProofService'
import { SsoService } from '../ssoService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../events', () => ({
  emitSsoEvent: jest.fn().mockResolvedValue(undefined),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

describe('Phase 2.1 characterization & cutover: HRD and initiation', () => {
  const savedSecret = process.env.SSO_STATE_SECRET
  const savedCompat = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION

  beforeAll(() => {
    process.env.SSO_STATE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'
  })

  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SSO_STATE_SECRET
    else process.env.SSO_STATE_SECRET = savedSecret
    if (savedCompat === undefined) delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    else process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = savedCompat
  })

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
  })

  it('preserves pre-cutover HRD and unbound initiation when compatibility mode is explicitly true', async () => {
    process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = 'true'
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
    expect((await hrd.findActiveConfigByEmailDomain('alice@northwind.example'))?.id).toBe(configRow.id)
    expect(await hrd.findActiveConfigByEmailDomain('alice@unknown.example')).toBeNull()

    const config = {
      id: configRow.id,
      tenantId: configRow.tenant_id,
      organizationId: configRow.organization_id,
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
  })

  it('enforces verified ownership in HRD and bound initiation by default', async () => {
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
    const proofService = {
      isDomainVerifiedForConfig: jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
    }
    const ssoService = new SsoService(
      {} as EntityManager,
      { resolve: () => provider } as unknown as SsoProviderRegistry,
      {} as never,
      {} as TenantDataEncryptionService,
      {} as never,
      {} as never,
      proofService as unknown as SsoDomainProofService,
    )

    await expect(
      ssoService.initiateLogin(config.id, '/backend', 'http://localhost:3000/api/sso/callback/oidc'),
    ).rejects.toThrow('verified email domain')

    await expect(
      ssoService.initiateLogin(config.id, '/backend', 'http://localhost:3000/api/sso/callback/oidc', {
        verifiedDomain: 'northwind.example',
        expectedTenantId: config.tenantId,
      }),
    ).rejects.toThrow('not verified')

    const verified = await ssoService.initiateLogin(
      config.id,
      '/backend',
      'http://localhost:3000/api/sso/callback/oidc',
      {
        verifiedDomain: 'northwind.example',
        expectedTenantId: config.tenantId,
      },
    )
    expect(verified.redirectUrl).toBe('https://idp.northwind.example/authorize?state=abc')
  })
})

import { asValue, createContainer } from 'awilix'
import type { HeaderGetter } from '@open-mercato/shared/lib/hostname'
import { register } from '../../di'
import { classifyPublicLegalHost } from '../publicTenantScope'
import type { PublicLegalHostScope } from '../publicTenantScope'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const MISSING_TENANT = '99999999-9999-4999-8999-999999999999'

function makeHeaders(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    get(name: string) {
      return map.get(name.toLowerCase()) ?? null
    },
  }
}

function makeEm(opts?: {
  activeTenants?: string[]
  bindings?: Record<string, string>
  throwOnFindOne?: boolean
}) {
  const active = new Set(opts?.activeTenants ?? [TENANT_A, TENANT_B])
  const bindings = opts?.bindings ?? {}
  return {
    fork() {
      return this
    },
    getConnection() {
      return {
        execute: jest.fn(async (_sql: string, params: string[]) => {
          const id = params?.[0]
          return id && active.has(id) ? [{ id }] : []
        }),
      }
    },
    findOne: jest.fn(async (_entity: unknown, where: { hostname?: string }) => {
      if (opts?.throwOnFindOne) throw new Error('db down')
      const tenantId = where.hostname ? bindings[where.hostname] : undefined
      return tenantId ? { hostname: where.hostname, tenantId } : null
    }),
  }
}

describe('classifyPublicLegalHost', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.PLATFORM_DOMAINS
    delete process.env.LEGAL_DOCUMENTS_DEFAULT_TENANT_ID
    delete process.env.FORCE_HOST_SECRET
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('classifies localhost and openmercato.com as platform hosts without a default tenant', async () => {
    const em = makeEm()
    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'localhost:3000' }), em: em as never }),
    ).resolves.toEqual({ class: 'platform', tenantId: null, hostname: 'localhost' })

    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'OPENMERCATO.COM:443' }), em: em as never }),
    ).resolves.toEqual({ class: 'platform', tenantId: null, hostname: 'openmercato.com' })
  })

  it('exposes the same env, config, instance, bound and unknown scopes through its optional peer resolver', async () => {
    let defaultTenantId: string | null = TENANT_A
    const container = createContainer()
    register(container)
    container.register({
      em: asValue(makeEm({ bindings: { 'legal.acme.example': TENANT_A } })),
      moduleConfigService: asValue({
        getRecord: async () => ({ value: { defaultTenantId }, updatedAt: null }),
      }),
    })
    const resolveHost = container.createScope()
      .resolve<(headers: HeaderGetter) => Promise<PublicLegalHostScope>>('publicLegalHostResolver')
    const platform = makeHeaders({ host: 'localhost:3000' })

    await expect(resolveHost(platform)).resolves.toEqual({
      class: 'platform', tenantId: TENANT_A, hostname: 'localhost',
    })
    process.env.LEGAL_DOCUMENTS_DEFAULT_TENANT_ID = TENANT_B
    await expect(resolveHost(platform)).resolves.toEqual({
      class: 'platform', tenantId: TENANT_B, hostname: 'localhost',
    })
    delete process.env.LEGAL_DOCUMENTS_DEFAULT_TENANT_ID
    defaultTenantId = null
    await expect(resolveHost(platform)).resolves.toEqual({
      class: 'platform', tenantId: null, hostname: 'localhost',
    })
    await expect(resolveHost(makeHeaders({ host: 'legal.acme.example' }))).resolves.toEqual({
      class: 'tenant', tenantId: TENANT_A, hostname: 'legal.acme.example',
    })
    await expect(resolveHost(makeHeaders({ host: 'unbound.example' }))).resolves.toEqual({
      class: 'unknown', hostname: 'unbound.example',
    })
  })

  it('treats an unresolvable default tenant id as unset (instance fallback)', async () => {
    process.env.LEGAL_DOCUMENTS_DEFAULT_TENANT_ID = MISSING_TENANT
    const em = makeEm({ activeTenants: [TENANT_A] })
    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'openmercato.com' }), em: em as never }),
    ).resolves.toEqual({ class: 'platform', tenantId: null, hostname: 'openmercato.com' })
  })

  it('classifies a bound custom hostname as tenant and an unbound host as unknown', async () => {
    const em = makeEm({ bindings: { 'legal.acme.example': TENANT_A } })
    await expect(
      classifyPublicLegalHost({
        headers: makeHeaders({ 'x-forwarded-host': 'Legal.Acme.Example:443, proxy.internal' }),
        em: em as never,
      }),
    ).resolves.toEqual({ class: 'tenant', tenantId: TENANT_A, hostname: 'legal.acme.example' })

    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'unknown.attacker.example' }), em: em as never }),
    ).resolves.toEqual({ class: 'unknown', hostname: 'unknown.attacker.example' })
  })

  it('keeps a legacy binding row naming a platform host inert because platform is checked first', async () => {
    const em = makeEm({ bindings: { 'openmercato.com': TENANT_A } })
    const result = await classifyPublicLegalHost({
      headers: makeHeaders({ host: 'openmercato.com' }),
      em: em as never,
    })
    expect(result).toEqual({ class: 'platform', tenantId: null, hostname: 'openmercato.com' })
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('classifies missing, unparseable, malformed, and DB-error hosts as unknown', async () => {
    const em = makeEm()
    await expect(classifyPublicLegalHost({ headers: makeHeaders({}), em: em as never })).resolves.toEqual({
      class: 'unknown',
      hostname: null,
    })
    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'openmercato.com/evil' }), em: em as never }),
    ).resolves.toEqual({ class: 'unknown', hostname: null })
    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'bad host!' }), em: em as never }),
    ).resolves.toEqual({ class: 'unknown', hostname: null })
    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'singlelabel' }), em: em as never }),
    ).resolves.toEqual({ class: 'unknown', hostname: null })

    const failingEm = makeEm({ throwOnFindOne: true })
    await expect(
      classifyPublicLegalHost({ headers: makeHeaders({ host: 'custom.example.com' }), em: failingEm as never }),
    ).resolves.toEqual({ class: 'unknown', hostname: 'custom.example.com' })
  })

  it('honors X-Force-Host when NODE_ENV=test and X-Force-Host-Secret matches', async () => {
    process.env.FORCE_HOST_SECRET = 'test-secret-123'
    const em = makeEm({ bindings: { 'tenant-b.example.com': TENANT_B } })
    await expect(
      classifyPublicLegalHost({
        headers: makeHeaders({
          host: 'localhost:3000',
          'x-force-host': 'tenant-b.example.com',
          'x-force-host-secret': 'test-secret-123',
        }),
        em: em as never,
      }),
    ).resolves.toEqual({ class: 'tenant', tenantId: TENANT_B, hostname: 'tenant-b.example.com' })
  })
})

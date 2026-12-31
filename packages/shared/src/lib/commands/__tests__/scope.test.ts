import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
} from '@open-mercato/shared/lib/commands/scope'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})
const loggerWarn = createLogger('shared').warn as jest.Mock


type ScopeShape = NonNullable<CommandRuntimeContext['organizationScope']>

function buildCtx(overrides: {
  isSuperAdmin?: boolean
  tenantId?: string | null
  orgId?: string | null
  selectedOrganizationId?: string | null
  organizationScope?: ScopeShape | null
  systemActor?: boolean
}): CommandRuntimeContext {
  return {
    container: {} as CommandRuntimeContext['container'],
    auth: {
      sub: 'user-1',
      tenantId: overrides.tenantId === undefined ? 'tenant-1' : overrides.tenantId,
      orgId: overrides.orgId ?? null,
      isSuperAdmin: overrides.isSuperAdmin ?? false,
    },
    organizationScope: overrides.organizationScope ?? null,
    selectedOrganizationId: overrides.selectedOrganizationId ?? null,
    organizationIds: null,
    systemActor: overrides.systemActor,
  }
}

function buildScope(overrides: Partial<ScopeShape>): ScopeShape {
  return {
    selectedId: null,
    filterIds: null,
    allowedIds: null,
    tenantId: 'tenant-1',
    ...overrides,
  }
}

describe('ensureTenantScope', () => {
  it('denies a tenant-less non-superadmin acting on a tenant-scoped target with 404 (#3910, #13964)', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: false })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(CrudHttpError)
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(
      expect.objectContaining({ status: 404, body: { error: 'Not found' } }),
    )
  })

  it('allows super admins with no tenant context to act on tenant-scoped targets', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: true })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).not.toThrow()
  })

  it('preserves legacy system contexts without an authenticated actor', () => {
    const ctx = { ...buildCtx({}), auth: null }
    expect(() => ensureTenantScope(ctx, 'tenant-2')).not.toThrow()
  })

  it('denies an explicitly scoped system context acting on another tenant with 404 (#13964)', () => {
    const ctx = { ...buildCtx({ systemActor: true, organizationScope: buildScope({ tenantId: 'tenant-1' }) }), auth: null }
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(CrudHttpError)
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(
      expect.objectContaining({ status: 404, body: { error: 'Not found' } }),
    )
  })

  it('allows an explicitly scoped system context acting inside its own tenant', () => {
    const ctx = { ...buildCtx({ systemActor: true, organizationScope: buildScope({ tenantId: 'tenant-1' }) }), auth: null }
    expect(() => ensureTenantScope(ctx, 'tenant-1')).not.toThrow()
  })

  it('preserves legacy request-less contexts whose scope tenant is not a system grant', () => {
    const ctx = { ...buildCtx({ organizationScope: buildScope({ tenantId: 'tenant-1' }) }), auth: null }
    expect(() => ensureTenantScope(ctx, 'tenant-2')).not.toThrow()
  })

  it('preserves legacy system contexts that resolved no organization scope', () => {
    const ctx = { ...buildCtx({ systemActor: true }), auth: null }
    expect(() => ensureTenantScope(ctx, 'tenant-2')).not.toThrow()
  })

  it('denies authenticated tenant-less systemActor contexts unless they are superadmin (#3910, #13964)', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: false, systemActor: true })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(CrudHttpError)
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(
      expect.objectContaining({ status: 404, body: { error: 'Not found' } }),
    )
  })

  it('hides cross-tenant mismatch behind 404 while preserving the violation warning log (#13964)', () => {
    const originalNodeEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'development'
    loggerWarn.mockClear()
    try {
      const ctx = buildCtx({ tenantId: 'tenant-1' })
      expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(
        expect.objectContaining({ status: 404, body: { error: 'Not found' } }),
      )
      expect(loggerWarn).toHaveBeenCalledWith(
        'Forbidden tenant scope mismatch detected',
        expect.objectContaining({
          expectedTenantId: 'tenant-2',
          actualTenantId: 'tenant-1',
        }),
      )
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalNodeEnv
    }
  })

  it('allows a scoped principal acting inside its own tenant', () => {
    const ctx = buildCtx({ tenantId: 'tenant-1' })
    expect(() => ensureTenantScope(ctx, 'tenant-1')).not.toThrow()
  })

  it('uses a caller-supplied notFoundMessage so foreign-tenant 404 bodies match missing-record 404 bodies (#13964)', () => {
    const mismatchCtx = buildCtx({ tenantId: 'tenant-1' })
    expect(() => ensureTenantScope(mismatchCtx, 'tenant-2', 'Sales order not found')).toThrow(
      expect.objectContaining({ status: 404, body: { error: 'Sales order not found' } }),
    )

    const tenantlessCtx = buildCtx({ tenantId: null, isSuperAdmin: false })
    expect(() => ensureTenantScope(tenantlessCtx, 'tenant-2', 'Warehouse not found.')).toThrow(
      expect.objectContaining({ status: 404, body: { error: 'Warehouse not found.' } }),
    )
  })
})

describe('ensureOrganizationScope', () => {
  it('denies a restricted floating user acting on an org outside allowedIds (#2239)', () => {
    const ctx = buildCtx({
      orgId: null,
      selectedOrganizationId: null,
      organizationScope: buildScope({ allowedIds: ['org-a'], filterIds: ['org-a'] }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-b')).toThrow(CrudHttpError)
  })

  it('allows super admins', () => {
    const ctx = buildCtx({
      isSuperAdmin: true,
      organizationScope: buildScope({ allowedIds: ['org-a'] }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
  })

  it('allows truly unrestricted scope (allowedIds === null)', () => {
    const ctx = buildCtx({
      organizationScope: buildScope({ allowedIds: null }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
  })

  it('denies null-tenant organization scope for a non-superadmin (#3910)', () => {
    const ctx = buildCtx({
      tenantId: null,
      organizationScope: buildScope({ tenantId: null, allowedIds: null, filterIds: null }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-b')).toThrow(CrudHttpError)
  })

  it('allows null-tenant organization scope for a superadmin', () => {
    const ctx = buildCtx({
      tenantId: null,
      isSuperAdmin: true,
      organizationScope: buildScope({ tenantId: null, allowedIds: null, filterIds: null }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
  })

  it('preserves null-tenant organization scope for system contexts without an authenticated actor', () => {
    const ctx = {
      ...buildCtx({
        tenantId: null,
        organizationScope: buildScope({ tenantId: null, allowedIds: null, filterIds: null }),
      }),
      auth: null,
    }
    expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
  })

  it('denies authenticated null-tenant systemActor organization scopes unless they are superadmin (#3910)', () => {
    const ctx = buildCtx({
      tenantId: null,
      systemActor: true,
      organizationScope: buildScope({ tenantId: null, allowedIds: null, filterIds: null }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-b')).toThrow(CrudHttpError)
  })

  it('allows a restricted user acting on an org inside allowedIds (allow-path regression)', () => {
    const ctx = buildCtx({
      orgId: 'org-a',
      organizationScope: buildScope({ allowedIds: ['org-a'], filterIds: ['org-a'] }),
    })
    expect(() => ensureOrganizationScope(ctx, 'org-a')).not.toThrow()
  })

  describe('absent organization scope (Pattern C — legacy fallback, not deny)', () => {
    it('allows when no current org can be resolved', () => {
      const ctx = buildCtx({ orgId: null, selectedOrganizationId: null, organizationScope: null })
      expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
    })

    it('allows when the resolved current org matches the target', () => {
      const ctx = buildCtx({ selectedOrganizationId: 'org-a', organizationScope: null })
      expect(() => ensureOrganizationScope(ctx, 'org-a')).not.toThrow()
    })

    it('denies when the resolved current org differs from the target', () => {
      const ctx = buildCtx({ selectedOrganizationId: 'org-a', organizationScope: null })
      expect(() => ensureOrganizationScope(ctx, 'org-b')).toThrow(CrudHttpError)
    })
  })

  describe('fail-open-by-omission hardening (#2441)', () => {
    const originalNodeEnv = process.env.NODE_ENV
    const originalStrict = process.env.OM_ENFORCE_ORG_SCOPE_STRICT
    beforeEach(() => {
      // The scope loggers suppress output under NODE_ENV==='test'; flip it so the
      // observability signal becomes assertable, then restore in afterEach.
      process.env.NODE_ENV = 'development'
      loggerWarn.mockClear()
    })

    afterEach(() => {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalNodeEnv
      if (originalStrict === undefined) delete process.env.OM_ENFORCE_ORG_SCOPE_STRICT
      else process.env.OM_ENFORCE_ORG_SCOPE_STRICT = originalStrict
    })

    it('emits an observability warning when scope and currentOrg are both null', () => {
      delete process.env.OM_ENFORCE_ORG_SCOPE_STRICT
      const ctx = buildCtx({ orgId: null, selectedOrganizationId: null, organizationScope: null })
      expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
      expect(loggerWarn).toHaveBeenCalledWith(
        'Unscoped organization command executed without organization context',
        expect.objectContaining({ targetOrganizationId: 'org-b', strictEnforcement: false })
      )
    })

    it('throws when OM_ENFORCE_ORG_SCOPE_STRICT is enabled', () => {
      process.env.OM_ENFORCE_ORG_SCOPE_STRICT = 'true'
      const ctx = buildCtx({ orgId: null, selectedOrganizationId: null, organizationScope: null })
      expect(() => ensureOrganizationScope(ctx, 'org-b')).toThrow(CrudHttpError)
      expect(loggerWarn).toHaveBeenCalledWith(
        'Unscoped organization command executed without organization context',
        expect.objectContaining({ targetOrganizationId: 'org-b', strictEnforcement: true })
      )
    })

    it('does not warn or throw when there is no target organization to validate', () => {
      delete process.env.OM_ENFORCE_ORG_SCOPE_STRICT
      const ctx = buildCtx({ orgId: null, selectedOrganizationId: null, organizationScope: null })
      expect(() => ensureOrganizationScope(ctx, '')).not.toThrow()
      expect(loggerWarn).not.toHaveBeenCalled()
    })
  })
})

describe('ensureOrganizationBelongsToTenant', () => {
  const tenantId = '550e8400-e29b-41d4-a716-446655440001'
  const organizationId = '550e8400-e29b-41d4-a716-446655440002'

  it('allows a live organization belonging to the tenant', async () => {
    const em = {
      findOne: jest.fn(async () => ({ id: organizationId })),
    } as unknown as Parameters<typeof ensureOrganizationBelongsToTenant>[0]

    await expect(ensureOrganizationBelongsToTenant(em, { tenantId, organizationId })).resolves.toBeUndefined()
    expect(em.findOne).toHaveBeenCalledWith(
      Organization,
      { id: organizationId, tenant: tenantId, deletedAt: null },
      { fields: ['id'] },
    )
  })

  it('throws 403 when the organization does not belong to the tenant or does not exist', async () => {
    const em = {
      findOne: jest.fn(async () => null),
    } as unknown as Parameters<typeof ensureOrganizationBelongsToTenant>[0]

    await expect(ensureOrganizationBelongsToTenant(em, { tenantId, organizationId })).rejects.toMatchObject({
      status: 403,
      body: { error: 'Forbidden' },
    })
  })

  it('throws 403 without querying when tenantId or organizationId is blank', async () => {
    const em = {
      findOne: jest.fn(async () => ({ id: organizationId })),
    } as unknown as Parameters<typeof ensureOrganizationBelongsToTenant>[0]

    await expect(ensureOrganizationBelongsToTenant(em, { tenantId: '   ', organizationId })).rejects.toMatchObject({
      status: 403,
      body: { error: 'Forbidden' },
    })
    await expect(ensureOrganizationBelongsToTenant(em, { tenantId, organizationId: '' })).rejects.toMatchObject({
      status: 403,
      body: { error: 'Forbidden' },
    })
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('converts Postgres invalid-UUID errors (22P02) into 403 Forbidden', async () => {
    const em = {
      findOne: jest.fn(async () => {
        const err = new Error('invalid input syntax for type uuid') as Error & { code?: string }
        err.code = '22P02'
        throw err
      }),
    } as unknown as Parameters<typeof ensureOrganizationBelongsToTenant>[0]

    await expect(ensureOrganizationBelongsToTenant(em, { tenantId, organizationId: 'not-a-uuid' })).rejects.toMatchObject({
      status: 403,
      body: { error: 'Forbidden' },
    })
  })

  it('rethrows unexpected database errors', async () => {
    const failure = new Error('connection lost')
    const em = {
      findOne: jest.fn(async () => {
        throw failure
      }),
    } as unknown as Parameters<typeof ensureOrganizationBelongsToTenant>[0]

    await expect(ensureOrganizationBelongsToTenant(em, { tenantId, organizationId })).rejects.toBe(failure)
  })
})

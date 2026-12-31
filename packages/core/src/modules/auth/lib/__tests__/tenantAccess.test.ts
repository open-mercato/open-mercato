import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceTenantSelection, requireSuperAdmin, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'

describe('enforceTenantSelection', () => {
  it('allows superadmin to target a tenant different from the current header tenant only when RBAC confirms it', async () => {
    const loadAcl = jest.fn().mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    const resolve = jest.fn(() => ({ loadAcl }))

    await expect(
      enforceTenantSelection(
        {
          auth: {
            sub: 'user-1',
            tenantId: 'tenant-header',
            orgId: 'org-header',
            isSuperAdmin: true,
          },
          container: { resolve },
        },
        'tenant-form',
      ),
    ).resolves.toBe('tenant-form')

    expect(resolve).toHaveBeenCalledWith('rbacService')
    expect(loadAcl).toHaveBeenCalledWith('user-1', {
      tenantId: 'tenant-header',
      organizationId: 'org-header',
    })
  })

  it('rejects a stale or org-scoped auth.isSuperAdmin flag when RBAC denies superadmin (#5580)', async () => {
    const loadAcl = jest.fn().mockResolvedValue({
      isSuperAdmin: false,
      features: ['*'],
      organizations: ['org-header'],
    })
    const resolve = jest.fn(() => ({ loadAcl }))

    await expect(
      enforceTenantSelection(
        {
          auth: {
            sub: 'user-scoped',
            tenantId: 'tenant-header',
            orgId: 'org-header',
            isSuperAdmin: true,
          },
          container: { resolve },
        },
        'tenant-other',
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Not authorized to target this tenant.' },
    })

    expect(loadAcl).toHaveBeenCalledWith('user-scoped', {
      tenantId: 'tenant-header',
      organizationId: 'org-header',
    })
  })

  it('fails closed when rbac.loadAcl throws even if auth.isSuperAdmin is true (#5580)', async () => {
    const loadAcl = jest.fn().mockRejectedValue(new Error('db unavailable'))
    const resolve = jest.fn(() => ({ loadAcl }))
    const ctx = {
      auth: {
        sub: 'user-1',
        tenantId: 'tenant-header',
        orgId: 'org-header',
        isSuperAdmin: true,
      },
      container: { resolve },
    }

    await expect(enforceTenantSelection(ctx, 'tenant-other')).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Not authorized to target this tenant.' },
    })
    await expect(resolveIsSuperAdmin(ctx)).resolves.toBe(false)
    expect(loadAcl).toHaveBeenCalledTimes(1)
  })

  it('uses actorTenantId instead of switched tenantId in enforceTenantSelection (#5580)', async () => {
    const loadAcl = jest.fn().mockResolvedValue({ isSuperAdmin: false, features: [], organizations: ['actor-org'] })
    const resolve = jest.fn(() => ({ loadAcl }))

    await expect(
      enforceTenantSelection(
        {
          auth: {
            sub: 'user-switched',
            tenantId: 'switched-tenant',
            orgId: 'switched-org',
            actorTenantId: 'actor-tenant',
            actorOrgId: 'actor-org',
            isSuperAdmin: true,
          },
          container: { resolve },
        },
        'switched-tenant',
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Not authorized to target this tenant.' },
    })
  })

  it('evaluates RBAC against actorTenantId and actorOrgId when present (#5580)', async () => {
    const loadAcl = jest.fn().mockResolvedValue({ isSuperAdmin: false, features: [], organizations: ['actor-org'] })
    const resolve = jest.fn(() => ({ loadAcl }))

    const result = await resolveIsSuperAdmin({
      auth: {
        sub: 'api_key:key-1',
        tenantId: 'switched-tenant',
        orgId: 'switched-org',
        actorTenantId: 'actor-tenant',
        actorOrgId: 'actor-org',
        isSuperAdmin: true,
      },
      container: { resolve },
    })

    expect(result).toBe(false)
    expect(loadAcl).toHaveBeenCalledWith('api_key:key-1', {
      tenantId: 'actor-tenant',
      organizationId: 'actor-org',
    })
  })

  it('normalizes whitespace actorTenantId and actorOrgId to null (#5580)', async () => {
    const loadAcl = jest.fn().mockResolvedValue({ isSuperAdmin: false, features: [], organizations: [] })
    const resolve = jest.fn(() => ({ loadAcl }))

    const result = await resolveIsSuperAdmin({
      auth: {
        sub: 'user-whitespace',
        tenantId: 'tenant-fallback',
        orgId: 'org-fallback',
        actorTenantId: '   ',
        actorOrgId: '  ',
        isSuperAdmin: true,
      },
      container: { resolve },
    })

    expect(result).toBe(false)
    expect(loadAcl).toHaveBeenCalledWith('user-whitespace', {
      tenantId: null,
      organizationId: null,
    })
  })

  it('rejects requireSuperAdmin when RBAC denies a raw auth.isSuperAdmin flag (#5580)', async () => {
    const loadAcl = jest.fn().mockResolvedValue({ isSuperAdmin: false, features: [], organizations: ['org-1'] })
    const resolve = jest.fn(() => ({ loadAcl }))

    await expect(
      requireSuperAdmin({
        auth: {
          sub: 'user-1',
          tenantId: 'tenant-1',
          orgId: 'org-1',
          isSuperAdmin: true,
        },
        container: { resolve },
      }),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Forbidden' },
    })
  })

  it('rejects non-superadmin targeting a tenant different from the current header tenant', async () => {
    const resolve = jest.fn(() => ({
      loadAcl: jest.fn(),
    }))

    await expect(
      enforceTenantSelection(
        {
          auth: {
            sub: 'user-1',
            tenantId: 'tenant-header',
            orgId: 'org-header',
            isSuperAdmin: false,
          },
          container: { resolve },
        },
        'tenant-form',
      ),
    ).rejects.toMatchObject<Partial<CrudHttpError>>({
      status: 403,
      body: { error: 'Not authorized to target this tenant.' },
    })
  })

  it('falls back to the current tenant when non-superadmin omits tenant selection', async () => {
    const resolve = jest.fn(() => ({
      loadAcl: jest.fn(),
    }))

    await expect(
      enforceTenantSelection(
        {
          auth: {
            sub: 'user-1',
            tenantId: 'tenant-header',
            orgId: 'org-header',
            isSuperAdmin: false,
          },
          container: { resolve },
        },
        undefined,
      ),
    ).resolves.toBe('tenant-header')
  })
})

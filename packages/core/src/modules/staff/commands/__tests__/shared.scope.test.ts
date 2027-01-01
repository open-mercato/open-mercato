import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { commandActorScope, ensureTenantScope, resolveCommandActorScope } from '../shared'

function buildCtx(overrides: {
  tenantId?: string | null
  isSuperAdmin?: boolean
}): CommandRuntimeContext {
  return {
    container: {} as CommandRuntimeContext['container'],
    auth: {
      sub: 'user-1',
      tenantId: overrides.tenantId === undefined ? 'tenant-1' : overrides.tenantId,
      orgId: null,
      isSuperAdmin: overrides.isSuperAdmin ?? false,
    },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  }
}

describe('staff command scope helpers', () => {
  it('keeps the synchronous scope helper in sync with command execution', async () => {
    const ctx = { ...buildCtx({}), selectedOrganizationId: 'org-1', organizationIds: ['org-1'] }
    const scope = commandActorScope(ctx)
    expect(scope).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1' })
    await expect(resolveCommandActorScope(ctx)).resolves.toEqual(scope)
    expect(() => commandActorScope({ ...ctx, organizationIds: [] })).toThrow('staff.errors.forbidden')
  })

  it('denies a tenant-less non-superadmin acting on a tenant-scoped staff target (#3910)', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: false })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(CrudHttpError)
  })

  it('allows super admins with no tenant context to act on tenant-scoped staff targets', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: true })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).not.toThrow()
  })
})

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ensureTenantScope } from '../shared'

const context: CommandRuntimeContext = {
  container: {} as CommandRuntimeContext['container'],
  auth: { sub: 'staff-1', tenantId: null, orgId: null, isSuperAdmin: false },
  organizationScope: null,
  selectedOrganizationId: null,
  organizationIds: null,
}

describe('WMS command tenant scope', () => {
  it('requires a tenant for an authenticated non-superadmin', () => {
    expect(() => ensureTenantScope(context, 'tenant-1')).toThrow(CrudHttpError)
  })

  it('accepts a matching tenant for an authenticated principal', () => {
    const auth = { sub: 'staff-1', tenantId: 'tenant-1', orgId: null, isSuperAdmin: false }
    expect(() => ensureTenantScope({ ...context, auth }, 'tenant-1')).not.toThrow()
  })
})

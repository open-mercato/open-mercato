import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ensureResourceScope, ensureTenantScope, requireResourceRecordId } from '../shared'
import resourcePolish from '../../i18n/pl.json'
import appPolish from '../../../../../../../apps/mercato/src/i18n/pl.json'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback: string) => {
      const polish: Record<string, string> = { ...appPolish, ...resourcePolish }
      return polish[key] ?? fallback
    },
  }),
}))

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

describe('resources command scope helpers', () => {
  it('localizes a Resource scope refusal and an invalid record id', async () => {
    const ctx = buildCtx({ tenantId: 'tenant-1' })
    ctx.selectedOrganizationId = 'org-1'
    await expect(ensureResourceScope(ctx, { tenantId: 'tenant-1', organizationId: 'org-2' }))
      .rejects.toMatchObject({ status: 403, body: { error: 'Zabroniony' } })
    await expect(requireResourceRecordId('invalid'))
      .rejects.toMatchObject({ status: 400, body: { error: 'Nieprawidłowe dane wejściowe' } })
  })

  it('denies a tenant-less non-superadmin acting on a tenant-scoped resources target (#3910)', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: false })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(CrudHttpError)
  })

  it('allows super admins with no tenant context to act on tenant-scoped resources targets', () => {
    const ctx = buildCtx({ tenantId: null, isSuperAdmin: true })
    expect(() => ensureTenantScope(ctx, 'tenant-2')).not.toThrow()
  })
})

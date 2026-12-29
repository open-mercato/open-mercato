import { parseArgs } from 'node:util'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { Module, ModuleCli } from '@open-mercato/shared/modules/registry'
import { z } from 'zod'

const usage = 'Usage: mercato auth revoke-all-sessions (--tenant <uuid> | --all)'

function parseScope(args: string[]): string | null {
  const { values } = parseArgs({
    args,
    options: {
      tenant: { type: 'string', multiple: true },
      all: { type: 'boolean', multiple: true },
    },
  })
  const tenants = values.tenant ?? []
  const allFlags = values.all ?? []
  if (tenants.length === 0 && allFlags.length === 1) return null
  if (tenants.length === 1 && allFlags.length === 0) {
    const tenant = z.string().uuid().safeParse(tenants[0])
    if (tenant.success) return tenant.data.toLowerCase()
  }
  throw new Error(usage)
}

export function withSessionRevocationCommand(modules: Module[]): Module[] {
  const command: ModuleCli = {
    command: 'revoke-all-sessions',
    databaseAccess: 'tenant-or-maintenance',
    help: usage,
    async run(args) {
      const tenantId = parseScope(args)
      const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
      const container = await createRequestContainer()
      try {
        const em = container.resolve<EntityManager>('em')
        const auth = container.resolve<AuthService>('authService')
        const customer = isModuleEnabled('customer_accounts', modules)
          ? container.resolve<CustomerSessionService>('customerSessionService')
          : null
        const counts = await em.transactional(async (transaction) => {
          const staff = await auth.deleteSessionsInScope(tenantId, transaction)
          const portal = customer ? await customer.revokeSessionsInScope(tenantId, transaction) : 0
          return { staff, portal }
        })
        const customerStatus = customer ? '' : ' (customer_accounts disabled)'
        process.stdout.write(`Revoked session rows: staff ${counts.staff}, customer ${counts.portal}${customerStatus}\n`)
      } finally {
        await container.dispose()
      }
    },
  }
  return modules.map((module) => {
    if (module.id !== 'auth' || module.cli?.some((entry) => entry.command === command.command)) return module
    return { ...module, cli: [...(module.cli ?? []), command] }
  })
}

import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DashboardRoleWidgets } from '@open-mercato/core/modules/dashboards/data/entities'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { appendWidgetsToRoles, dashboardDefaultRoleNames, findRoleByName, resolveAnalyticsWidgetIds, selectDefaultRoleWidgetIds } from './lib/role-widgets'
import { findAnalyticsExampleData } from './seed/analytics'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { z } from 'zod'
import { repairDashboardRoleWidgets } from './lib/repair-role-widgets'

type Args = Record<string, string>

function parseArgs(rest: string[]): Args {
  const args: Args = {}
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '')
    const value = rest[i + 1]
    if (key) args[key] = value ?? ''
  }
  return args
}

export async function seedDashboardDefaultsForTenant(
  em: EntityManager,
  {
    tenantId,
    organizationId = null,
    roleNames = [...dashboardDefaultRoleNames],
    widgetIds,
    logger,
  }: {
    tenantId: string
    organizationId?: string | null
    roleNames?: string[]
    widgetIds?: string[]
    logger?: (message: string) => void
  },
): Promise<boolean> {
  if (!tenantId) throw new Error('tenantId is required')
  const log = logger ?? (() => {})

  const widgets = await loadAllWidgets()
  const widgetMap = new Map(widgets.map((widget) => [widget.metadata.id, widget]))
  const resolvedWidgetIds = widgetIds && widgetIds.length
    ? widgetIds.filter((id) => widgetMap.has(id))
    : null
  if (resolvedWidgetIds && resolvedWidgetIds.length === 0) {
    log('No widgets resolved for dashboard seeding.')
    return false
  }

  await em.transactional(async (tem) => {
    for (const roleName of roleNames) {
      const roleWidgetIds = resolvedWidgetIds ?? selectDefaultRoleWidgetIds(widgets, roleName)
      if (!roleWidgetIds.length) {
        log(`No widgets resolved for role "${roleName}".`)
        continue
      }
      const role = await findRoleByName(tem, roleName, tenantId)
      if (!role) {
        log(`Skipping role "${roleName}" (not found)`)
        continue
      }
      const existing = await tem.findOne(DashboardRoleWidgets, {
        roleId: String(role.id),
        tenantId,
        organizationId,
        deletedAt: null,
      })
      if (existing) {
        existing.widgetIdsJson = roleWidgetIds
        tem.persist(existing)
        log(`Updated dashboard widgets for role "${roleName}"`)
      } else {
        const record = tem.create(DashboardRoleWidgets, {
          roleId: String(role.id),
          tenantId,
          organizationId,
          widgetIdsJson: roleWidgetIds,
          createdAt: new Date(),
          updatedAt: null,
          deletedAt: null,
        })
        tem.persist(record)
        log(`Created dashboard widgets for role "${roleName}"`)
      }
    }
  })

  return true
}

const repairRoleWidgetsOptions = z.strictObject({
  tenant: z.uuid(),
  organization: z.uuid().optional(),
  'tenant-wide': z.literal(true).optional(),
  apply: z.literal(true).optional(),
}).refine((options) => Boolean(options.organization) !== Boolean(options['tenant-wide']))

const repairRoleWidgetsUsage = 'mercato dashboards repair-role-widgets --tenant <uuid> (--organization <uuid> | --tenant-wide) [--apply]'

const repairRoleWidgets: ModuleCli = {
  command: 'repair-role-widgets',
  help: repairRoleWidgetsUsage,
  async run(rest) {
    const { t } = await resolveTranslations()
    const options = repairRoleWidgetsOptions.safeParse(parseModuleCliOptions(rest))
    if (!options.success) throw new Error(t('dashboards.cli.repairRoleWidgets.usage', { command: repairRoleWidgetsUsage }))

    const { tenant, organization, apply = false } = options.data
    const { resolve } = await createRequestContainer()
    const result = await repairDashboardRoleWidgets(resolve<EntityManager>('em'), {
      tenantId: tenant,
      organizationId: organization ?? null,
      apply,
    }, t)

    console.log(apply
      ? t('dashboards.cli.repairRoleWidgets.applied', result)
      : t('dashboards.cli.repairRoleWidgets.preview', result))
  },
}

const seedDefaults: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'seed-defaults',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = args.tenant || args.tenantId || null
    const organizationId = args.organization || args.organizationId || null
    const roleCsv = args.roles || 'superadmin,admin,employee'
    const widgetCsv = args.widgets || ''
    if (!tenantId) {
      console.error('Usage: mercato dashboards seed-defaults --tenant <tenantId> [--roles superadmin,admin,employee] [--widgets id1,id2]')
      return
    }

    const roleNames = parseCommaSeparatedList(roleCsv)

    if (!roleNames.length) {
      console.log('No roles provided, nothing to seed.')
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any

    await seedDashboardDefaultsForTenant(em as EntityManager, {
      tenantId,
      organizationId,
      roleNames,
      widgetIds: widgetCsv ? parseCommaSeparatedList(widgetCsv) : undefined,
      logger: (message) => console.log(message),
    })
  },
}

const enableAnalyticsWidgets: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'enable-analytics-widgets',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = args.tenant || args.tenantId || null
    const organizationId = args.organization || args.organizationId || args.org || null
    const roleCsv = args.roles || 'admin,employee'
    if (!tenantId) {
      console.error('Usage: mercato dashboards enable-analytics-widgets --tenant <tenantId> [--org <orgId>] [--roles admin,employee]')
      return
    }

    const roleNames = parseCommaSeparatedList(roleCsv)

    if (!roleNames.length) {
      console.log('No roles provided, nothing to update.')
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as EntityManager
    const widgetIds = await resolveAnalyticsWidgetIds()

    const updated = await appendWidgetsToRoles(em, {
      tenantId,
      organizationId,
      roleNames,
      widgetIds,
    })

    if (!updated) {
      console.log('No dashboard role widgets updated.')
    }
  },
}

const seedAnalytics: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'seed-analytics',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = args.tenant || args.tenantId || null
    const organizationId = args.organization || args.organizationId || args.org || null
    const months = args.months ? parseInt(args.months, 10) : 6
    const ordersPerMonth = args.ordersPerMonth ? parseInt(args.ordersPerMonth, 10) : 50

    if (!tenantId || !organizationId) {
      console.error('Usage: mercato dashboards seed-analytics --tenant <tenantId> --organization <organizationId> [--months 6] [--ordersPerMonth 50]')
      return
    }

    const provider = findAnalyticsExampleData()
    if (!provider) {
      const { t } = await resolveTranslations()
      console.log(t('dashboards.cli.analytics.exampleDataUnavailable'))
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve<EntityManager>('em')

    console.log(`Seeding analytics data for ${months} months with ~${ordersPerMonth} orders/month...`)

    try {
      const result = await em.transactional(async (tem) =>
        provider.seed(tem, { tenantId, organizationId }, { months, ordersPerMonth })
      )

      if (result.orders === 0) {
        console.log('Analytics data already exists. Skipping seed.')
      } else {
        console.log(`Seeded analytics data:`)
        console.log(`  - Orders: ${result.orders}`)
        console.log(`  - Customers: ${result.customers}`)
        console.log(`  - Products: ${result.products}`)
        console.log(`  - Deals: ${result.deals}`)
      }
    } catch (error) {
      console.error('Failed to seed analytics data:', error)
    }
  },
}

const debugAnalytics: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'debug-analytics',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = args.tenant || args.tenantId || null
    const organizationId = args.organization || args.organizationId || args.org || null

    if (!tenantId) {
      console.error('Usage: mercato dashboards debug-analytics --tenant <tenantId> [--organization <organizationId>]')
      return
    }

    const provider = findAnalyticsExampleData()
    if (!provider) {
      const { t } = await resolveTranslations()
      console.log(t('dashboards.cli.analytics.exampleDataUnavailable'))
      return
    }

    const { resolve } = await createRequestContainer()
    await provider.debug(resolve<EntityManager>('em'), { tenantId, organizationId }, (...values) => console.log(...values))
  },
}

export default [seedDefaults, enableAnalyticsWidgets, seedAnalytics, debugAnalytics, repairRoleWidgets]

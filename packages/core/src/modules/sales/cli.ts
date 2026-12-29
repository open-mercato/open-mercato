import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { seedSalesAdjustmentKinds, seedSalesStatusDictionaries } from './lib/dictionaries'
import { backfillDealLossReasonDictionary } from '@open-mercato/core/modules/customers/lib/dealLossReasons'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { seedSalesTaxRates } from './lib/seeds'
import { ensureExamplePaymentMethods, ensureExampleShippingMethods } from './seed/examples-data'
import { seedSalesExamples } from './seed/examples'
import { runPerfSeed } from './lib/perfSeed/run'
import { seedRevenueScenarios } from './seed/revenueScenarios'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { resolveOptionalBaseCurrencyResolver } from '@open-mercato/core/modules/dashboards/lib/optionalBaseCurrency'

function parseArgs(rest: string[]) {
  return parseModuleCliOptions(rest, { flagValue: undefined })
}

const seedTaxRatesCommand: ModuleCli = {
  command: 'seed-tax-rates',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-tax-rates --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    try {
      await em.transactional(async (tem) => {
        await seedSalesTaxRates(tem, { tenantId, organizationId })
      })
      console.log('🧾 Tax rates seeded for organization', organizationId)
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const seedStatusesCommand: ModuleCli = {
  command: 'seed-statuses',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-statuses --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      await em.transactional(async (tem) => {
        await seedSalesStatusDictionaries(tem, { tenantId, organizationId })
        await tem.flush()
      })
      console.log('🚦 Sales order statuses seeded for organization', organizationId)
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const seedAdjustmentKindsCommand: ModuleCli = {
  command: 'seed-adjustment-kinds',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-adjustment-kinds --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      await em.transactional(async (tem) => {
        await seedSalesAdjustmentKinds(tem, { tenantId, organizationId })
        await tem.flush()
      })
      console.log('⚙️  Sales adjustment kinds seeded for organization', organizationId)
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const backfillDealLossReasonsCommand: ModuleCli = {
  command: 'backfill-deal-loss-reasons',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales backfill-deal-loss-reasons --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      if (hasEnabledModulesRegistry() && !isModuleEnabled('customers')) {
        throw new Error('[internal] Customers must be enabled to backfill deal loss reasons.')
      }
      const result = await em.transactional(async (tem) => {
        const backfillResult = await backfillDealLossReasonDictionary(tem, { tenantId, organizationId })
        await tem.flush()
        return backfillResult
      })
      console.log(
        [
          `Deal loss reasons dictionary ready for organization ${organizationId}.`,
          `dictionaryId=${result.dictionaryId}`,
          `createdDictionary=${String(result.createdDictionary)}`,
          `revivedDictionary=${String(result.revivedDictionary)}`,
          `copiedLegacyEntries=${String(result.copiedLegacyEntries)}`,
          `seededDefaultEntries=${String(result.seededDefaultEntries)}`,
          `existingEntries=${String(result.existingEntries)}`,
        ].join(' '),
      )
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const seedShippingMethodsCommand: ModuleCli = {
  command: 'seed-shipping-methods',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-shipping-methods --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      await em.transactional(async (tem) => {
        await ensureExampleShippingMethods(tem, { tenantId, organizationId })
      })
      console.log('🚚 Shipping methods seeded for organization', organizationId)
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const seedPaymentMethodsCommand: ModuleCli = {
  command: 'seed-payment-methods',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-payment-methods --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      await em.transactional(async (tem) => {
        await ensureExamplePaymentMethods(tem, { tenantId, organizationId })
      })
      console.log('💳 Payment methods seeded for organization', organizationId)
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const seedExamplesCommand: ModuleCli = {
  command: 'seed-examples',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-examples --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      const seeded = await em.transactional(async (tem) =>
        seedSalesExamples(tem, container, { tenantId, organizationId })
      )
      if (seeded) {
        console.log('🧾 Sales example quotes and orders seeded for organization', organizationId)
      } else {
        console.log('Sales example data already present; skipping')
      }
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const seedPerfCommand: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'seed-perf',
  async run(rest) {
    process.exitCode = await runPerfSeed(rest, {
      createContainer: () => createRequestContainer(),
      writeLine: (line) => console.log(line),
      writeError: (line) => console.error(line),
    })
  },
}

const seedRevenueScenariosCommand: ModuleCli = {
  command: 'seed-revenue-scenarios',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? args.orgId ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato sales seed-revenue-scenarios --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      const currency = await resolveOptionalBaseCurrencyResolver(container)?.resolveBaseCurrency({ tenantId, organizationIds: [organizationId] })
      if (currency?.status !== 'resolved') throw new Error('[internal] Configure a base currency in the organization first')
      const count = await em.transactional((transaction) => seedRevenueScenarios(transaction, { tenantId, organizationId }, currency.code))
      const cache = container.resolve<CacheStrategy>('cache')
      await runWithCacheTenant(tenantId, () => cache.deleteByTags(['widget-data:sales:orders', `dashboards:insights:${tenantId}`]))
      console.log(`Revenue scenarios ready (${count} orders added). Compare Sep 8 to 14 or Sep 22 to 28, 2025 with the previous period.`)
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') {
        await disposable.dispose()
      }
    }
  },
}

const salesCliCommands: ModuleCli[] = [
  seedTaxRatesCommand,
  seedStatusesCommand,
  seedAdjustmentKindsCommand,
  backfillDealLossReasonsCommand,
  seedShippingMethodsCommand,
  seedPaymentMethodsCommand,
  seedExamplesCommand,
  seedPerfCommand,
  seedRevenueScenariosCommand,
]

export default salesCliCommands

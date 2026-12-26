import { z } from 'zod'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RateFetchingService } from './services/rateFetchingService'
import { NBPProvider } from './services/providers/nbp'
import { NBPAverageRateProvider } from './services/providers/nbpAverage'
import { RaiffeisenPolandProvider } from './services/providers/raiffeisen'
import { CurrencyFetchConfig } from './data/entities'
import { seedExampleCurrencies } from './lib/seeds'

function parseArgs(args: string[]): Record<string, string | boolean> {
  return parseModuleCliOptions(args)
}

function fetchDates(args: Record<string, string | boolean>): Date[] {
  const isRange = args.from !== undefined || args.to !== undefined
  if (isRange && (args.date !== undefined || !args.from || !args.to)) {
    throw new Error('[internal] Use either --date or both --from and --to')
  }
  if (!isRange && args.date === undefined) return [new Date()]

  const day = z.iso.date()
  const start = day.safeParse(isRange ? args.from : args.date)
  const end = day.safeParse(isRange ? args.to : args.date)
  if (!start.success || !end.success || start.data > end.data) {
    throw new Error('[internal] Expected valid YYYY-MM-DD dates in chronological order')
  }

  const dates: Date[] = []
  const last = new Date(end.data)
  for (const date = new Date(start.data); date <= last; date.setUTCDate(date.getUTCDate() + 1)) {
    dates.push(new Date(date))
  }
  return dates
}

const fetchRatesCommand: ModuleCli = {
  command: 'fetch-rates',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? '')

    if (!tenantId || !organizationId) {
      console.error(
        'Usage: mercato currencies fetch-rates --tenant <id> --org <id> [options]'
      )
      console.error('Options:')
      console.error('  --date YYYY-MM-DD       Fetch for specific date (default: today)')
      console.error('  --from YYYY-MM-DD       Start date for range')
      console.error('  --to YYYY-MM-DD         End date for range')
      console.error('  --provider NAME         Provider source(s), comma-separated (default: NBP and Raiffeisen Bank Polska, independent of UI settings)')
      return
    }

    const dates = fetchDates(args)
    const container = await createRequestContainer()

    try {
      const em = container.resolve<EntityManager>('em')
      const fetchService = new RateFetchingService(em)

      // Register providers
      fetchService.registerProvider(new NBPProvider())
      fetchService.registerProvider(new NBPAverageRateProvider())
      fetchService.registerProvider(new RaiffeisenPolandProvider())

      const providers = typeof args.provider === 'string'
        ? args.provider.split(',').map((provider) => provider.trim())
        : undefined

      let totalFetched = 0
      const allErrors: string[] = []

      for (const date of dates) {
        const dateStr = date.toISOString().split('T')[0]
        console.log(`\n🔄 Fetching for ${dateStr}...`)

        const result = await fetchService.fetchRatesForDate(
          date,
          { tenantId, organizationId },
          { providers }
        )

        totalFetched += result.totalFetched

        console.log(`  ✅ Fetched ${result.totalFetched} rates`)

        for (const [provider, data] of Object.entries(result.byProvider)) {
          console.log(`    ${provider}: ${data.count} rates`)
          if (data.errors?.length) {
            data.errors.forEach((err) => console.log(`      ⚠️  ${err}`))
          }
        }

        if (result.errors.length > 0) {
          result.errors.forEach((err) => console.log(`  ❌ ${err}`))
          allErrors.push(...result.errors)
        }
      }

      console.log(`\n✨ Complete! Total rates fetched: ${totalFetched}`)

      if (allErrors.length > 0) {
        console.log(`⚠️  Encountered ${allErrors.length} error(s)`)
      }
    } catch (err: any) {
      console.error('❌ Error:', err.message)
      process.exit(1)
    } finally {
      await (container as any).dispose?.()
    }
  },
}

const listProvidersCommand: ModuleCli = {
  command: 'list-providers',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.org ?? '')

    console.log('📋 Available Currency Rate Providers:\n')
    console.log('  • NBP (National Bank of Poland)')
    console.log('    - ~13 currencies with bid/ask rates')
    console.log('    - Table C: Buy/Sell rates')
    console.log('  • NBP average rates (tables A/B)')
    console.log('    - Official foreign-currency to PLN average rates')
    console.log('')
    console.log('  • Raiffeisen Bank Polska')
    console.log('    - 4 major currencies (EUR, USD, CHF, GBP)')
    console.log('    - Intraday rates with buy/sell spreads')

    if (tenantId && organizationId) {
      const container = await createRequestContainer()

      try {
        const em = container.resolve<EntityManager>('em')

        const configs = await em.find(CurrencyFetchConfig, {
          tenantId,
          organizationId,
        })

        if (configs.length > 0) {
          console.log('\n📊 Configuration Status:')

          for (const config of configs) {
            const status = config.isEnabled ? '✅ Enabled' : '⭕ Disabled'
            const lastSync = config.lastSyncAt
              ? new Date(config.lastSyncAt).toISOString()
              : 'Never'

            console.log(`\n  ${config.provider}: ${status}`)
            console.log(`    Last Sync: ${lastSync}`)
            if (config.lastSyncCount !== null) {
              console.log(`    Last Count: ${config.lastSyncCount} rates`)
            }
            if (config.syncTime) {
              console.log(`    Preferred time for external scheduling: ${config.syncTime}`)
            }
          }
        }
      } finally {
        await (container as any).dispose?.()
      }
    }
  },
}

const seed: ModuleCli = {
  command: 'seed',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? '')
    const organizationId = String(args.organizationId ?? args.orgId ?? args.org ?? '')
    if (!tenantId || !organizationId) {
      console.error('Usage: mercato currencies seed --tenant <tenantId> --org <organizationId>')
      return
    }
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager)

    const seeded = await em.transactional(async (tem) => {
      return seedExampleCurrencies(tem, { tenantId, organizationId })
    })

    console.log(seeded ? 'Currencies seeded for organization' : 'Currencies already present; skipping', organizationId)
  },
}

export default [seed, fetchRatesCommand, listProvidersCommand]

import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BusinessRule } from './data/entities'
import { GUARD_RULES_SEED_DATA } from './data/guard-rules-seed'
import {
  invalidateBusinessRuleDiscoveryCache,
  resolveBusinessRuleDiscoveryCache,
} from './lib/rule-engine'

const logger = createLogger('business_rules').child({ component: 'cli' })

/**
 * Parse CLI arguments
 */
function parseArgs(args: string[]) {
  const result: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.replace(/^-+/, '')
    const value = args[i + 1]
    if (key && value) {
      result[key] = value
    }
  }
  return result
}

/**
 * Seed guard rules for workflow checkout demo
 */
const seedGuardRules: ModuleCli = {
  command: 'seed-guard-rules',
  async run(rest: string[]) {
    const args = parseArgs(rest)
    const tenantId = String(args.tenantId ?? args.tenant ?? args.t ?? '')
    const organizationId = String(args.organizationId ?? args.orgId ?? args.org ?? args.o ?? '')

    if (!tenantId || !organizationId) {
      logger.error('Usage: mercato business_rules seed-guard-rules --tenant <tenantId> --org <organizationId>')
      logger.error('   or: mercato business_rules seed-guard-rules -t <tenantId> -o <organizationId>')
      return
    }

    const container = await createRequestContainer()
    try {
      const em = container.resolve<EntityManager>('em')
      const cache = resolveBusinessRuleDiscoveryCache(container.resolve)
      const scope = { tenantId, organizationId }

      logger.info('Seeding guard rules', { tenantId, organizationId, total: GUARD_RULES_SEED_DATA.length })
      let seededCount = 0
      let skippedCount = 0

      for (const ruleData of GUARD_RULES_SEED_DATA) {
        const existing = await findOneWithDecryption(
          em,
          BusinessRule,
          {
            ruleId: ruleData.ruleId,
            tenantId,
            organizationId,
          },
          undefined,
          scope,
        )

        if (existing) {
          logger.info('Guard rule already exists, skipping', { ruleId: ruleData.ruleId })
          skippedCount++
          continue
        }

        const rule = em.create(BusinessRule, {
          ...ruleData,
          tenantId,
          organizationId,
        })

        await em.persist(rule).flush()
        await invalidateBusinessRuleDiscoveryCache(cache, tenantId, organizationId)
        logger.info('Seeded guard rule', { ruleId: rule.ruleId, ruleName: rule.ruleName })
        seededCount++
      }

      logger.info('Guard rules seeding complete', {
        seededCount,
        skippedCount,
        total: GUARD_RULES_SEED_DATA.length,
      })
    } catch (error) {
      logger.error('Error seeding guard rules', { err: error, tenantId, organizationId })
      getTelemetryRuntime()?.reportError(error, {
        module: 'business_rules',
        code: 'business_rules.cli_seed_guard_rules_failed',
      })
      throw error
    } finally {
      if (typeof (container as { dispose?: () => Promise<void> | void }).dispose === 'function') {
        await (container as { dispose: () => Promise<void> | void }).dispose()
      }
    }
  },
}

const businessRulesCliCommands = [
  seedGuardRules,
]

export default businessRulesCliCommands

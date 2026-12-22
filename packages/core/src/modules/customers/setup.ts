import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import type { CacheStrategy } from '@open-mercato/cache'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { EntityManager } from '@mikro-orm/postgresql'
import { FeatureToggle } from '@open-mercato/core/modules/feature_toggles/data/entities'
import {
  ensureCustomerCustomFieldDefinitions,
  seedCustomerDictionaries,
  seedCurrencyDictionary,
  seedCustomerExamples,
  seedDefaultPipeline,
} from './cli'
import { ensureDictionaryEntry } from './commands/shared'
import { prepareCompanyRelationshipTypeCacheInvalidation, seedCompanyRelationshipTypes } from './lib/companyRelationshipTypes'
import { DEFAULT_CUSTOMER_ROLE_TYPES } from './lib/customerRoleTypes'
import { seedDealLossReasons } from './lib/dealLossReasons'
import { prepareDealTypeCacheInvalidation, seedDealTypes } from './lib/dealTypes'
import { seedDefaultCompanyLinkTypes } from './lib/companyLinks'
import { prepareRelationshipHealthCacheInvalidation, seedRelationshipHealth } from './lib/relationshipHealthSeed'

const interactionFeatureToggles = [
  {
    identifier: 'customers.interactions.unified',
    name: 'Unified Interactions',
    description: 'When enabled, interactions use the unified canonical model instead of per-entity activity tracking.',
    category: 'customers',
    type: 'boolean' as const,
    defaultValue: false,
  },
  {
    identifier: 'customers.interactions.legacy-adapters',
    name: 'Interaction Legacy Adapters',
    description: 'When enabled, legacy activity/todo APIs are bridged to the canonical interaction model.',
    category: 'customers',
    type: 'boolean' as const,
    defaultValue: true,
  },
  {
    identifier: 'customers.interactions.external-sync',
    name: 'Interaction External Sync',
    description: 'When enabled, interactions can be synced from external systems (calendars, email providers).',
    category: 'customers',
    type: 'boolean' as const,
    defaultValue: false,
  },
]

async function seedInteractionFeatureToggles(em: EntityManager): Promise<void> {
  for (const toggle of interactionFeatureToggles) {
    const existing = await em.findOne(FeatureToggle, { identifier: toggle.identifier, deletedAt: null })
    if (existing) continue
    const entity = em.create(FeatureToggle, {
      identifier: toggle.identifier,
      name: toggle.name,
      description: toggle.description,
      category: toggle.category,
      type: toggle.type,
      defaultValue: toggle.defaultValue,
    })
    em.persist(entity)
  }
  await em.flush()
}

export const setup: ModuleSetupConfig = {
  seedDefaults: async (ctx) => {
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    await seedCustomerDictionaries(ctx.em, scope)
    let relationshipTypeSeed: Awaited<ReturnType<typeof seedCompanyRelationshipTypes>> = 'present'
    await withAtomicFlush(ctx.em, [async () => {
      relationshipTypeSeed = await seedCompanyRelationshipTypes(ctx.em, ctx.container, scope)
    }], { transaction: true })
    if (relationshipTypeSeed !== 'present') {
      const invalidate = await prepareCompanyRelationshipTypeCacheInvalidation(ctx.container, scope)
      await invalidate?.()
    }
    await seedCurrencyDictionary(ctx.em, scope)
    await seedDealLossReasons(ctx.em, scope)
    await withAtomicFlush(ctx.em, [async () => {
      const { outcome } = await seedDealTypes(ctx.em, scope)
      if (outcome === 'seeded' || outcome === 'adopted') {
        await deferAfterTransactionCommit(ctx.em, () => {
          const cache = tryResolve<CacheStrategy>(ctx.container, 'cache')
          return prepareDealTypeCacheInvalidation({ ...scope, cache })()
        })
      }
    }], { transaction: true })
    await withAtomicFlush(ctx.em, [async () => {
      const { outcome } = await seedRelationshipHealth(ctx.em, scope)
      if (outcome === 'seeded' || outcome === 'adopted') {
        await deferAfterTransactionCommit(ctx.em, () => {
          const cache = tryResolve<CacheStrategy>(ctx.container, 'cache')
          return prepareRelationshipHealthCacheInvalidation({ ...scope, cache })()
        })
      }
    }], { transaction: true })
    await seedDefaultPipeline(ctx.em, scope)
    await seedDefaultCompanyLinkTypes(ctx.em, scope)
    await ensureCustomerCustomFieldDefinitions(ctx.em, ctx.tenantId)
    await seedInteractionFeatureToggles(ctx.em)
    for (const entry of DEFAULT_CUSTOMER_ROLE_TYPES) {
      await ensureDictionaryEntry(ctx.em, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        kind: 'customer_role_type',
        value: entry.value,
        label: entry.label,
        color: entry.color,
        icon: entry.icon,
      })
    }
  },

  seedExamples: async (ctx) => {
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    await seedCustomerExamples(ctx.em, ctx.container, scope)
  },

  defaultRoleFeatures: {
    admin: [
      'customers.*',
      'sales.reopen',
      // `auth.users.list` is granted alongside `customers.*` so the owner picker resolves
      // user names in CRM-preset apps where the optional `staff` module is absent.
      // Without it the fallback to /api/auth/users returns 403 and owners show as "Unknown".
      // Existing tenants pick this up via `yarn mercato auth sync-role-acls`.
      'auth.users.list',
    ],
    employee: [
      'customers.people.view',
      'customers.people.manage',
      'customers.companies.view',
      'customers.companies.manage',
      'customers.deals.view',
      'customers.deals.manage',
      'customers.activities.view',
      'customers.activities.manage',
      'customers.pipelines.view',
      'customers.interactions.view',
      'customers.widgets.todos',
      'customers.widgets.next-interactions',
      'customers.widgets.new-customers',
      'customers.widgets.new-deals',
      'customers.roles.view',
      'customers.roles.manage',
      'customers.email.compose',
      'customers.email.summarize',
      'customers.email.share_conversation',
      // Required so the staff-absent fallback to /api/auth/users succeeds for employees too.
      // See `admin` entry above for full rationale.
      'auth.users.list',
    ],
  },
}

export default setup

import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export const FEATURE_TOGGLE_ENTITY_NAME = 'FeatureToggle'
export const FEATURE_TOGGLE_TABLE_NAME = 'feature_toggles'

export const GUIDED_TOURS_STANDALONE_TOGGLE = {
  identifier: 'guided_tours.standalone',
  name: 'Standalone Guided Tours',
  description: 'When enabled, in-app standalone guided tours and their launchers are available to users.',
  category: 'guided_tours',
  type: 'boolean' as const,
  defaultValue: false,
} as const

type FeatureToggleSeed = {
  identifier: string
  name: string
  description: string
  category: string
  type: 'boolean'
  defaultValue: boolean
}

export async function seedGuidedToursStandaloneToggle(em: EntityManager): Promise<void> {
  const metadata = em.getMetadata().getByClassName<FeatureToggleSeed, false>(FEATURE_TOGGLE_ENTITY_NAME, false)
  if (!metadata || metadata.tableName !== FEATURE_TOGGLE_TABLE_NAME) return
  const existing = await findOneWithDecryption(em, metadata.class, {
    identifier: GUIDED_TOURS_STANDALONE_TOGGLE.identifier,
  })
  if (existing) return
  em.persist(
    em.create(metadata.class, {
      identifier: GUIDED_TOURS_STANDALONE_TOGGLE.identifier,
      name: GUIDED_TOURS_STANDALONE_TOGGLE.name,
      description: GUIDED_TOURS_STANDALONE_TOGGLE.description,
      category: GUIDED_TOURS_STANDALONE_TOGGLE.category,
      type: GUIDED_TOURS_STANDALONE_TOGGLE.type,
      defaultValue: GUIDED_TOURS_STANDALONE_TOGGLE.defaultValue,
    }),
  )
  await em.flush()
}

export const setup: ModuleSetupConfig = {
  seedDefaults: async (ctx) => {
    await seedGuidedToursStandaloneToggle(ctx.em)
  },

  defaultRoleFeatures: {
    admin: ['guided_tours.view'],
    employee: ['guided_tours.view'],
  },
}

export default setup

import { createLogger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption' })

// Registration pattern for entity fields (for Turbopack compatibility).
// Use globalThis so registrations survive multi-chunk module duplication across
// API and RSC bundles, matching `entityIds.ts` and `../di/container.ts`.
export type EntityFieldsRegistry = Record<string, Record<string, string>>

const GLOBAL_ENTITY_FIELDS_KEY = '__openMercatoEntityFieldsRegistry__'

type EntityFieldsGlobalScope = typeof globalThis & {
  [GLOBAL_ENTITY_FIELDS_KEY]?: EntityFieldsRegistry | null
}

function entityFieldsGlobals(): EntityFieldsGlobalScope {
  return globalThis as EntityFieldsGlobalScope
}

export function registerEntityFields(registry: EntityFieldsRegistry) {
  const globals = entityFieldsGlobals()
  if ((globals[GLOBAL_ENTITY_FIELDS_KEY] ?? null) !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Entity fields re-registered (this may occur during HMR)')
  }
  globals[GLOBAL_ENTITY_FIELDS_KEY] = registry
}

/**
 * Get registered entity fields.
 *
 * @param throwIfNotRegistered - If true, throws error when entity fields are not registered.
 *                               If false, returns empty object (useful during module load).
 *                               Default: true
 */
export function getEntityFieldsRegistry(throwIfNotRegistered = true): EntityFieldsRegistry {
  const registry = entityFieldsGlobals()[GLOBAL_ENTITY_FIELDS_KEY] ?? null
  if (!registry) {
    if (throwIfNotRegistered) {
      throw new Error('[Bootstrap] Entity fields not registered. Call registerEntityFields() at bootstrap.')
    }
    return {} as EntityFieldsRegistry
  }
  return registry
}

/**
 * Get fields for a specific entity by slug.
 *
 * @param slug - The entity slug (e.g., 'user', 'sales_order')
 * @returns The entity's fields or undefined if not found
 */
export function getEntityFields(slug: string): Record<string, string> | undefined {
  const registry = getEntityFieldsRegistry(false)
  return registry[slug]
}

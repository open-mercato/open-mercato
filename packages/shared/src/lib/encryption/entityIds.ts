import type { EntityMetadata } from '@mikro-orm/core'
import { createLogger } from '../logger'

const logger = createLogger('shared').child({ component: 'encryption' })

// Registration pattern for publishable packages.
// Use globalThis to survive Next.js/Turbopack/tsx module duplication where the
// same file can be loaded as multiple module instances across server chunks
// (for example, API routes calling bootstrap-api while a public frontend RSC
// renders without running a second bootstrap). Mirrors `../di/container.ts`
// and `../modules/registry.ts`.
export type EntityIds = Record<string, Record<string, string>>

const GLOBAL_ENTITY_IDS_KEY = '__openMercatoEntityIds__'
const GLOBAL_ENTITY_ID_LOOKUP_KEY = '__openMercatoEntityIdLookup__'

type EntityIdsGlobalScope = typeof globalThis & {
  [GLOBAL_ENTITY_IDS_KEY]?: EntityIds | null
  [GLOBAL_ENTITY_ID_LOOKUP_KEY]?: Map<string, string> | null
}

function entityIdsGlobals(): EntityIdsGlobalScope {
  return globalThis as EntityIdsGlobalScope
}

export function registerEntityIds(E: EntityIds) {
  const globals = entityIdsGlobals()
  if ((globals[GLOBAL_ENTITY_IDS_KEY] ?? null) !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Entity IDs re-registered (this may occur during HMR)')
  }
  globals[GLOBAL_ENTITY_IDS_KEY] = E
  globals[GLOBAL_ENTITY_ID_LOOKUP_KEY] = null // Reset cache on re-registration
}

/**
 * Get registered entity IDs.
 *
 * @param throwIfNotRegistered - If true, throws error when entity IDs are not registered.
 *                               If false, returns empty object (useful during module load).
 *                               Default: true
 */
export function getEntityIds(throwIfNotRegistered = true): EntityIds {
  const entityIds = entityIdsGlobals()[GLOBAL_ENTITY_IDS_KEY] ?? null
  if (!entityIds) {
    if (throwIfNotRegistered) {
      throw new Error('[Bootstrap] Entity IDs not registered. Call registerEntityIds() at bootstrap.')
    }
    return {} as EntityIds
  }
  return entityIds
}

const toSnake = (value: string): string =>
  value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()

function getEntityIdLookup(): Map<string, string> {
  const globals = entityIdsGlobals()
  const cached = globals[GLOBAL_ENTITY_ID_LOOKUP_KEY] ?? null
  if (cached) return cached
  const E = getEntityIds()
  const map = new Map<string, string>()
  for (const mod of Object.values(E || {})) {
    for (const [key, entityId] of Object.entries(mod || {})) {
      const snake = toSnake(key)
      map.set(snake, entityId)
      // Also allow the original key and PascalCase class names to resolve
      map.set(key.toLowerCase(), entityId)
      map.set(
        key
          .split('_')
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(''),
        entityId,
      )
    }
  }
  globals[GLOBAL_ENTITY_ID_LOOKUP_KEY] = map
  return map
}

const normalizeKey = (value: string): string =>
  value
    .replace(/["'`]/g, '')
    .replace(/[\W]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()

const maybeSingularize = (value: string): string => {
  if (value.endsWith('ies')) return `${value.slice(0, -3)}y`
  if (value.endsWith('s')) return value.slice(0, -1)
  return value
}

export function resolveEntityIdFromMetadata(meta: EntityMetadata<any> | undefined): string | null {
  if (!meta) return null
  const candidates = [
    (meta as any).className,
    meta.name,
    (meta as any).collection,
    (meta as any).tableName,
  ].filter(Boolean) as string[]

  for (const raw of candidates) {
    const normalized = normalizeKey(raw)
    const singular = maybeSingularize(normalized)
    const snake = toSnake(raw)
    const snakeSingular = maybeSingularize(snake)
    const variants = [
      normalized,
      singular,
      normalized.replace(/_/g, ''), // Pascal-ish fallback
      singular.replace(/_/g, ''),
      snake,
      snakeSingular,
    ]
    const lookup = getEntityIdLookup()
    for (const candidate of variants) {
      if (!candidate) continue
      const id = lookup.get(candidate)
      if (id) return id
    }
  }
  return null
}

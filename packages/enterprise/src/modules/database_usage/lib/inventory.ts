import crypto from 'node:crypto'
import type { EntityMetadata } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import {
  getOrmEntityOwnership,
  type OrmEntityOwnershipEntry,
  type OrmEntityOwnershipSource,
} from '@open-mercato/shared/lib/db/entityOwnership'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { DATABASE_USAGE_SHARED_MODULE_ID } from './types'

export interface AttributedRelationSpec {
  id: string
  canonicalId: string
  entityName: string
  displayLabel: string
  moduleId: string
  moduleLabel: string
  ownerClaims: string[]
  aliases: string[]
  schemaName: string
  tableName: string
  qualifiedName: string
  source: 'app' | 'package' | 'mixed' | 'inferred'
  hasAmbiguousOwnership: boolean
}

export interface DatabaseUsageInventory {
  fingerprint: string
  enabledModuleCount: number
  relations: AttributedRelationSpec[]
  ambiguousOwnershipCount: number
  unsupportedRelationCount: number
  rollingOwnershipFallback: boolean
}

interface RawEntityClaim {
  moduleId: string
  exportName: string
  source: OrmEntityOwnershipSource | 'inferred'
}

function formatModuleLabel(mod: Module | undefined, moduleId: string): string {
  if (moduleId === DATABASE_USAGE_SHARED_MODULE_ID) {
    return 'Shared / unattributed'
  }
  const title = mod?.info?.title?.trim()
  if (title) return title
  return moduleId
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function formatEntityLabel(exportName: string): string {
  const spaced = exportName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
  return spaced.length > 0 ? spaced : exportName
}

export function buildOpaqueEntityId(canonicalId: string): string {
  const digest = crypto.createHash('sha256').update(canonicalId).digest('hex').slice(0, 24)
  return `ent_${digest}`
}

function resolveDefaultSchema(em: EntityManager): string {
  const config = (em as unknown as { config?: { get?: (key: string) => unknown } }).config
  const configured = typeof config?.get === 'function' ? config.get('schema') : undefined
  if (typeof configured === 'string' && configured.trim().length > 0 && configured.trim() !== '*') {
    return configured.trim()
  }
  return 'public'
}

function isStoredManagedEntityMeta(meta: EntityMetadata): boolean {
  if (!meta) return false
  if (meta.abstract) return false
  if (meta.virtual) return false
  if (meta.embeddable) return false
  if (meta.view) return false
  if (meta.expression) return false
  const tableName = typeof meta.collection === 'string' ? meta.collection.trim() : ''
  return tableName.length > 0
}

function resolveSchemaName(meta: EntityMetadata, defaultSchema: string): string {
  const raw = typeof meta.schema === 'string' ? meta.schema.trim() : ''
  if (!raw || raw === '*') return defaultSchema
  return raw
}

function getStampedEntityName(ctor: unknown): string | null {
  const raw =
    typeof (ctor as { entityName?: unknown } | undefined)?.entityName === 'string'
      ? (ctor as { entityName: string }).entityName.trim()
      : ''
  if (!raw || !raw.includes('.')) return null
  return raw
}

function resolveFallbackClaim(
  meta: EntityMetadata,
  enabledModuleIds: ReadonlySet<string>,
): RawEntityClaim | null {
  const rawEntityName = getStampedEntityName(meta.class)
  if (!rawEntityName) return null
  const dotIdx = rawEntityName.indexOf('.')
  const moduleId = rawEntityName.slice(0, dotIdx).trim()
  const exportName = rawEntityName.slice(dotIdx + 1).trim()
  if (!moduleId || !exportName || !enabledModuleIds.has(moduleId)) return null
  return { moduleId, exportName, source: 'inferred' }
}

export interface BuildInventoryDependencies {
  em: EntityManager
  modules?: readonly Module[]
  ownershipEntries?: readonly OrmEntityOwnershipEntry[] | null
  entityMetas?: readonly EntityMetadata[]
  defaultSchema?: string
}

/**
 * Builds the canonical enabled-module entity attribution inventory.
 *
 * Ownership is determined strictly from generated entity ownership metadata
 * (or verified `entityName` provenance during a rolling mismatch) intersected
 * with active enabled modules and MikroORM metadata — never guessed from table
 * prefixes, class names, or package lists.
 */
export function buildDatabaseUsageInventory(deps: BuildInventoryDependencies): DatabaseUsageInventory {
  const modules = deps.modules ?? getModules()
  const moduleMap = new Map<string, Module>()
  for (const mod of modules) {
    if (mod?.id) moduleMap.set(mod.id, mod)
  }
  const enabledModuleIds = new Set<string>(moduleMap.keys())

  const ownershipEntries = deps.ownershipEntries !== undefined ? deps.ownershipEntries : getOrmEntityOwnership()
  const rollingOwnershipFallback = ownershipEntries === null

  const claimsByCtor = new Map<unknown, RawEntityClaim[]>()
  if (ownershipEntries) {
    for (const entry of ownershipEntries) {
      if (!entry || typeof entry.moduleId !== 'string' || !enabledModuleIds.has(entry.moduleId)) {
        continue
      }
      const existing = claimsByCtor.get(entry.entity) ?? []
      const duplicate = existing.some(
        (item) => item.moduleId === entry.moduleId && item.exportName === entry.exportName,
      )
      if (!duplicate) {
        existing.push({
          moduleId: entry.moduleId,
          exportName: entry.exportName,
          source: entry.source,
        })
        claimsByCtor.set(entry.entity, existing)
      }
    }
  }

  const claimsByStampedKey = new Map<string, RawEntityClaim[]>()
  for (const [ctor, claims] of claimsByCtor.entries()) {
    const keys = new Set<string>()
    const stamped = getStampedEntityName(ctor)
    if (stamped) keys.add(stamped)
    for (const claim of claims) {
      keys.add(`${claim.moduleId}.${claim.exportName}`)
    }
    for (const key of keys) {
      const existing = claimsByStampedKey.get(key) ?? []
      for (const claim of claims) {
        const duplicate = existing.some(
          (item) => item.moduleId === claim.moduleId && item.exportName === claim.exportName,
        )
        if (!duplicate) {
          existing.push(claim)
        }
      }
      claimsByStampedKey.set(key, existing)
    }
  }

  const defaultSchema = deps.defaultSchema ?? resolveDefaultSchema(deps.em)
  const allMetas = deps.entityMetas ?? listEntityMetadata(deps.em)

  let unsupportedRelationCount = 0
  let missingProvenanceFallback = false

  type RelationBucket = {
    schemaName: string
    tableName: string
    qualifiedName: string
    claims: RawEntityClaim[]
  }

  const buckets = new Map<string, RelationBucket>()

  for (const meta of allMetas) {
    const directClaims = claimsByCtor.get(meta.class)
    const stampedKey = !directClaims?.length ? getStampedEntityName(meta.class) : null
    const crossChunkClaims = stampedKey ? claimsByStampedKey.get(stampedKey) : undefined
    let resolvedClaims: RawEntityClaim[] = []
    if (directClaims && directClaims.length > 0) {
      resolvedClaims = directClaims
    } else if (crossChunkClaims && crossChunkClaims.length > 0) {
      resolvedClaims = crossChunkClaims
    } else if (rollingOwnershipFallback) {
      const fallback = resolveFallbackClaim(meta, enabledModuleIds)
      if (fallback) {
        resolvedClaims = [fallback]
      } else if (isStoredManagedEntityMeta(meta)) {
        missingProvenanceFallback = true
      }
    }

    if (resolvedClaims.length === 0) {
      continue
    }

    if (!isStoredManagedEntityMeta(meta)) {
      unsupportedRelationCount += 1
      continue
    }

    const schemaName = resolveSchemaName(meta, defaultSchema)
    const tableName = meta.collection.trim()
    const qualifiedName = `${schemaName}.${tableName}`
    const key = `${schemaName}\0${tableName}`

    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        schemaName,
        tableName,
        qualifiedName,
        claims: [],
      }
      buckets.set(key, bucket)
    }
    for (const claim of resolvedClaims) {
      const duplicate = bucket.claims.some(
        (existing) => existing.moduleId === claim.moduleId && existing.exportName === claim.exportName,
      )
      if (!duplicate) {
        bucket.claims.push(claim)
      }
    }
  }

  const relations: AttributedRelationSpec[] = []
  let ambiguousOwnershipCount = 0

  for (const bucket of buckets.values()) {
    const ownerClaims = Array.from(new Set(bucket.claims.map((claim) => claim.moduleId))).sort((a, b) =>
      a.localeCompare(b),
    )
    const exportNames = Array.from(new Set(bucket.claims.map((claim) => claim.exportName))).sort((a, b) =>
      a.localeCompare(b),
    )
    const sources = new Set(bucket.claims.map((claim) => claim.source))

    const hasAmbiguousOwnership = ownerClaims.length > 1
    if (hasAmbiguousOwnership) {
      ambiguousOwnershipCount += 1
    }

    const moduleId = hasAmbiguousOwnership ? DATABASE_USAGE_SHARED_MODULE_ID : ownerClaims[0]
    const moduleLabel = formatModuleLabel(moduleMap.get(moduleId), moduleId)
    const primaryExport = exportNames[0] ?? bucket.tableName
    const aliases = exportNames.slice(1)
    const canonicalId = hasAmbiguousOwnership
      ? `${DATABASE_USAGE_SHARED_MODULE_ID}:${bucket.schemaName}.${bucket.tableName}`
      : `${moduleId}.${primaryExport}@${bucket.schemaName}.${bucket.tableName}`

    const source: AttributedRelationSpec['source'] =
      sources.size > 1
        ? 'mixed'
        : sources.has('app')
          ? 'app'
          : sources.has('package')
            ? 'package'
            : 'inferred'

    relations.push({
      id: buildOpaqueEntityId(canonicalId),
      canonicalId,
      entityName: hasAmbiguousOwnership
        ? `${DATABASE_USAGE_SHARED_MODULE_ID}.${primaryExport}`
        : `${moduleId}.${primaryExport}`,
      displayLabel:
        aliases.length > 0
          ? `${formatEntityLabel(primaryExport)} (+${aliases.length})`
          : formatEntityLabel(primaryExport),
      moduleId,
      moduleLabel,
      ownerClaims,
      aliases,
      schemaName: bucket.schemaName,
      tableName: bucket.tableName,
      qualifiedName: bucket.qualifiedName,
      source,
      hasAmbiguousOwnership,
    })
  }

  relations.sort((left, right) => {
    const byMod = left.moduleId.localeCompare(right.moduleId)
    if (byMod !== 0) return byMod
    const byName = left.canonicalId.localeCompare(right.canonicalId)
    if (byName !== 0) return byName
    return left.id.localeCompare(right.id)
  })

  const fingerprintInput = JSON.stringify({
    enabledModules: Array.from(enabledModuleIds).sort((a, b) => a.localeCompare(b)),
    rollingOwnershipFallback: rollingOwnershipFallback && missingProvenanceFallback,
    relations: relations.map((rel) => ({
      id: rel.id,
      canonicalId: rel.canonicalId,
      moduleId: rel.moduleId,
      ownerClaims: rel.ownerClaims,
      schemaName: rel.schemaName,
      tableName: rel.tableName,
      source: rel.source,
    })),
  })
  const fingerprint = crypto.createHash('sha256').update(fingerprintInput).digest('hex').slice(0, 32)

  return {
    fingerprint,
    enabledModuleCount: enabledModuleIds.size,
    relations,
    ambiguousOwnershipCount,
    unsupportedRelationCount,
    rollingOwnershipFallback: rollingOwnershipFallback && missingProvenanceFallback,
  }
}

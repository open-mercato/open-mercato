import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'

export type DataExitScope = { tenantId: string; organizationId: string | null }

export type DataExitMode = 'encrypted' | 'plain'

export const DATA_EXIT_PROFILES = ['standard', 'gdpr_return'] as const
export type DataExitProfile = (typeof DATA_EXIT_PROFILES)[number]

export type DataExitGdprReturnDynamicResolution = {
  /** Row-scoped allowlisted nested leaf paths per structured JSONB column (e.g. `{ doc: ['title'] }`). */
  allowNestedPaths?: Record<string, string[]>
  /** Explicit fail-closed unresolved source when a dynamic payload cannot be safely projected. */
  unresolved?: {
    target: string
    reason: 'missing_projection' | 'unclassified_custom_entity_doc'
  }
}

export type DataExitGdprReturnDynamicNestedPathsResolver = (ctx: {
  em?: EntityManager | null
  scope: DataExitScope
  row: Record<string, unknown>
}) => Promise<DataExitGdprReturnDynamicResolution | null>

export type DataExitGdprReturnEntityPolicy = {
  /** Explicitly allowlisted top-level column names for `profile: 'gdpr_return'`. */
  allowFields: string[]
  /** Explicitly allowlisted dot-separated leaf paths per structured JSON column. */
  allowNestedPaths?: Record<string, string[]>
  /**
   * Additive: structured JSONB column names read internally for row-scoped dynamic leaf projection
   * (never exported wholesale; omitted fail-closed unless `resolveDynamicNestedPaths` returns safe leaf paths).
   */
  dynamicNestedColumns?: string[]
  /** Additive: owner-controlled row-scoped leaf allowlist / unresolved resolver for dynamic JSONB columns. */
  resolveDynamicNestedPaths?: DataExitGdprReturnDynamicNestedPathsResolver
}

export type DataExitGdprReturnExternalObjectRef = {
  id: string
  path: string
  contentType?: string | null
  sizeBytes?: number | null
}

export type DataExitGdprReturnExternalObjectSource = {
  id: string
  kind: string
  enumerate(ctx: DataExitContext): Promise<DataExitGdprReturnExternalObjectRef[]>
}

export type DataExitGdprReturnDeclaration = {
  entities?: Record<string, DataExitGdprReturnEntityPolicy>
  externalObjects?: DataExitGdprReturnExternalObjectSource[]
}

export type DataExitBatch = {
  file: string
  records: Record<string, unknown>[]
  attachmentIds?: string[]
  cursor: unknown
}

export type DataExitReadRowsOptions = {
  after?: unknown
  limit?: number
}

export type DataExitReadRowsResult = {
  rows: Record<string, unknown>[]
  cursor: unknown
}

export type DataExitContext = {
  scope: DataExitScope
  mode: DataExitMode
  cursor: unknown | null
  em: EntityManager
  container: AwilixContainer
  signal: AbortSignal
  readRows(entityId: string, opts?: DataExitReadRowsOptions): Promise<DataExitReadRowsResult>
}

export type DataExitEstimate = {
  records: number
  bytes?: number
  files?: number
  exact: boolean
}

export type DataExitStrategy = {
  id: string
  entities: string[]
  format?: string
  estimate(ctx: DataExitContext): Promise<DataExitEstimate>
  export(ctx: DataExitContext): AsyncIterable<DataExitBatch>
}

export type DataExitModuleDeclaration = {
  strategies?: DataExitStrategy[]
  exclude?: Record<string, { reason: string }>
  denyFields?: Record<string, string[]>
  includeTenantSharedRowsInOrgScope?: boolean
  /** Additive GDPR tenant-return allowlist projection & external object sources (`profile: 'gdpr_return'`). */
  gdprReturn?: DataExitGdprReturnDeclaration
}

export type ModuleDataExitDeclaration = DataExitModuleDeclaration & { moduleId: string }

export const DATA_EXIT_MAX_BATCH_RECORDS = 1000

const SNAKE_SEGMENT = /^[a-z][a-z0-9_]*$/
const STRATEGY_ID = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/
const ENTITY_ID = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/
const BATCH_FILE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_\-/.]+$/

const entityIdSchema = z.string().regex(ENTITY_ID, 'entity id must look like "<module>:<entity>"')

export const dataExitStrategySchema = z.object({
  id: z.string().regex(STRATEGY_ID, 'strategy id must look like "<moduleId>.<snake_name>"'),
  entities: z.array(entityIdSchema),
  format: z.string().min(1).max(40).optional(),
  estimate: z.custom<DataExitStrategy['estimate']>((value) => typeof value === 'function', 'estimate must be a function'),
  export: z.custom<DataExitStrategy['export']>((value) => typeof value === 'function', 'export must be a function'),
})

const FIELD_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const NESTED_LEAF_PATH = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$/

export const dataExitGdprReturnEntityPolicySchema = z.object({
  allowFields: z.array(z.string().regex(FIELD_NAME, 'field name must be a valid identifier')),
  allowNestedPaths: z
    .record(
      z.string().regex(FIELD_NAME, 'column name must be a valid identifier'),
      z.array(z.string().regex(NESTED_LEAF_PATH, 'nested leaf path must be dot-separated identifiers')),
    )
    .optional(),
  dynamicNestedColumns: z
    .array(z.string().regex(FIELD_NAME, 'column name must be a valid identifier'))
    .optional(),
  resolveDynamicNestedPaths: z
    .custom<DataExitGdprReturnDynamicNestedPathsResolver>(
      (value) => typeof value === 'function',
      'resolveDynamicNestedPaths must be a function',
    )
    .optional(),
})

export const dataExitGdprReturnExternalObjectSourceSchema = z.object({
  id: z.string().regex(STRATEGY_ID, 'external object source id must look like "<moduleId>.<snake_name>"'),
  kind: z.string().min(1).max(60),
  enumerate: z.custom<DataExitGdprReturnExternalObjectSource['enumerate']>(
    (value) => typeof value === 'function',
    'enumerate must be a function',
  ),
})

export const dataExitGdprReturnDeclarationSchema = z.object({
  entities: z.record(entityIdSchema, dataExitGdprReturnEntityPolicySchema).optional(),
  externalObjects: z.array(dataExitGdprReturnExternalObjectSourceSchema).optional(),
})

export const dataExitModuleDeclarationSchema = z.object({
  strategies: z.array(dataExitStrategySchema).optional(),
  exclude: z.record(entityIdSchema, z.object({ reason: z.string().min(1) })).optional(),
  denyFields: z.record(entityIdSchema, z.array(z.string().min(1))).optional(),
  includeTenantSharedRowsInOrgScope: z.boolean().optional(),
  gdprReturn: dataExitGdprReturnDeclarationSchema.optional(),
})

export const dataExitBatchSchema = z.object({
  file: z.string().regex(BATCH_FILE, 'batch file must be a relative path without ".."'),
  records: z.array(z.record(z.string(), z.unknown())).max(DATA_EXIT_MAX_BATCH_RECORDS),
  attachmentIds: z.array(z.string().uuid()).optional(),
  cursor: z.unknown(),
})

function entityModule(entityId: string): string {
  return entityId.slice(0, entityId.indexOf(':'))
}

export function validateDataExitDeclaration(moduleId: string, declaration: unknown): DataExitModuleDeclaration {
  if (!SNAKE_SEGMENT.test(moduleId)) {
    throw new Error(`[data-exit] Invalid module id "${moduleId}"`)
  }
  const parsed = dataExitModuleDeclarationSchema.safeParse(declaration)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`[data-exit] Invalid declaration in module "${moduleId}": ${issue?.path.join('.') || '(root)'} ${issue?.message ?? ''}`.trim())
  }
  const value = parsed.data as DataExitModuleDeclaration
  const claimed = new Map<string, string>()
  for (const strategy of value.strategies ?? []) {
    if (!strategy.id.startsWith(`${moduleId}.`)) {
      throw new Error(`[data-exit] Strategy "${strategy.id}" must be prefixed with its module id "${moduleId}."`)
    }
    for (const entityId of strategy.entities) {
      if (entityModule(entityId) !== moduleId) {
        throw new Error(`[data-exit] Strategy "${strategy.id}" claims entity "${entityId}" owned by another module`)
      }
      const previous = claimed.get(entityId)
      if (previous) {
        throw new Error(`[data-exit] Entity "${entityId}" is claimed by both "${previous}" and "${strategy.id}"`)
      }
      claimed.set(entityId, strategy.id)
    }
  }
  for (const entityId of Object.keys(value.exclude ?? {})) {
    if (entityModule(entityId) !== moduleId) {
      throw new Error(`[data-exit] Module "${moduleId}" cannot exclude entity "${entityId}" owned by another module`)
    }
    if (claimed.has(entityId)) {
      throw new Error(`[data-exit] Entity "${entityId}" is both excluded and claimed by "${claimed.get(entityId)}"`)
    }
  }
  for (const entityId of Object.keys(value.gdprReturn?.entities ?? {})) {
    if (entityModule(entityId) !== moduleId) {
      throw new Error(`[data-exit] Module "${moduleId}" cannot declare gdprReturn policy for "${entityId}" owned by another module`)
    }
  }
  for (const source of value.gdprReturn?.externalObjects ?? []) {
    if (!source.id.startsWith(`${moduleId}.`)) {
      throw new Error(`[data-exit] External object source "${source.id}" must be prefixed with its module id "${moduleId}."`)
    }
  }
  return value
}

export type GdprReturnProjectionResult = {
  projected: Record<string, unknown>
  omittedFields: string[]
  omittedNestedPaths: string[]
}

function readNestedValue(obj: Record<string, unknown>, segments: string[]): { found: boolean; value: unknown } {
  let cursor: unknown = obj
  for (const seg of segments) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor) || !(seg in (cursor as Record<string, unknown>))) {
      return { found: false, value: undefined }
    }
    cursor = (cursor as Record<string, unknown>)[seg]
  }
  return { found: true, value: cursor }
}

function writeNestedValue(target: Record<string, unknown>, segments: string[], value: unknown): void {
  let cursor = target
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]
    const next = cursor[seg]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      cursor[seg] = {}
    }
    cursor = cursor[seg] as Record<string, unknown>
  }
  cursor[segments[segments.length - 1]] = value
}

function collectLeafPaths(value: unknown, prefix: string, out: string[]): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    if (prefix) out.push(prefix)
    return
  }
  const keys = Object.keys(value as Record<string, unknown>)
  if (keys.length === 0) {
    if (prefix) out.push(prefix)
    return
  }
  for (const key of keys) {
    const next = prefix ? `${prefix}.${key}` : key
    collectLeafPaths((value as Record<string, unknown>)[key], next, out)
  }
}

/**
 * Default-deny field and nested-leaf allowlist projection for `profile: 'gdpr_return'`.
 * Opaque structured columns without an explicit `allowNestedPaths` entry are omitted
 * rather than exported wholesale.
 */
export function projectGdprReturnRecord(
  row: Record<string, unknown>,
  policy: DataExitGdprReturnEntityPolicy,
): GdprReturnProjectionResult {
  const allowSet = new Set(policy.allowFields)
  const nestedMap = policy.allowNestedPaths ?? {}
  const projected: Record<string, unknown> = {}
  const omittedFields: string[] = []
  const omittedNestedPaths: string[] = []

  for (const key of Object.keys(row)) {
    const val = row[key]
    const nestedAllow = nestedMap[key]
    if (nestedAllow) {
      if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
        const subProjected: Record<string, unknown> = {}
        const allowedPathSet = new Set(nestedAllow)
        for (const pathExpr of nestedAllow) {
          const segs = pathExpr.split('.')
          const found = readNestedValue(val as Record<string, unknown>, segs)
          if (found.found) {
            writeNestedValue(subProjected, segs, found.value)
          }
        }
        const allLeaves: string[] = []
        collectLeafPaths(val, '', allLeaves)
        for (const leaf of allLeaves) {
          if (!allowedPathSet.has(leaf)) {
            omittedNestedPaths.push(`${key}.${leaf}`)
          }
        }
        projected[key] = subProjected
      } else if (val === null || val === undefined) {
        projected[key] = val
      } else {
        omittedFields.push(key)
      }
      continue
    }

    if (!allowSet.has(key)) {
      omittedFields.push(key)
      continue
    }

    // Plain object payloads require an explicit allowNestedPaths projection
    if (val !== null && typeof val === 'object' && !(val instanceof Date) && !Array.isArray(val)) {
      omittedFields.push(key)
      continue
    }

    projected[key] = val
  }

  return {
    projected,
    omittedFields: omittedFields.sort((a, b) => a.localeCompare(b)),
    omittedNestedPaths: omittedNestedPaths.sort((a, b) => a.localeCompare(b)),
  }
}

export function collectDataExitDeclarations(
  entries: Array<{ moduleId: string; declaration: unknown }>,
): ModuleDataExitDeclaration[] {
  const strategyOwners = new Map<string, string>()
  const entityOwners = new Map<string, string>()
  const result: ModuleDataExitDeclaration[] = []
  for (const entry of entries) {
    const declaration = validateDataExitDeclaration(entry.moduleId, entry.declaration)
    for (const strategy of declaration.strategies ?? []) {
      const previousStrategy = strategyOwners.get(strategy.id)
      if (previousStrategy) {
        throw new Error(`[data-exit] Duplicate strategy id "${strategy.id}" declared by "${previousStrategy}" and "${entry.moduleId}"`)
      }
      strategyOwners.set(strategy.id, entry.moduleId)
      for (const entityId of strategy.entities) {
        const previousEntity = entityOwners.get(entityId)
        if (previousEntity) {
          throw new Error(`[data-exit] Entity "${entityId}" is claimed twice ("${previousEntity}" and "${strategy.id}")`)
        }
        entityOwners.set(entityId, strategy.id)
      }
    }
    result.push({ moduleId: entry.moduleId, ...declaration })
  }
  return result
}

export function getDataExitDeclarations(
  modules: ReadonlyArray<{ id: string; dataExit?: DataExitModuleDeclaration }>,
): ModuleDataExitDeclaration[] {
  return collectDataExitDeclarations(
    modules
      .filter((mod) => mod.dataExit !== undefined && mod.dataExit !== null)
      .map((mod) => ({ moduleId: mod.id, declaration: mod.dataExit })),
  )
}

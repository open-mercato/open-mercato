import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'

export type DataExitScope = { tenantId: string; organizationId: string | null }

export type DataExitMode = 'encrypted' | 'plain'

export type DataExitBatch = {
  file: string
  records: Record<string, unknown>[]
  attachmentIds?: string[]
  cursor: unknown
}

export type DataExitReadRowsOptions = {
  where?: Record<string, unknown>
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

export const dataExitModuleDeclarationSchema = z.object({
  strategies: z.array(dataExitStrategySchema).optional(),
  exclude: z.record(entityIdSchema, z.object({ reason: z.string().min(1) })).optional(),
  denyFields: z.record(entityIdSchema, z.array(z.string().min(1))).optional(),
  includeTenantSharedRowsInOrgScope: z.boolean().optional(),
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
  return value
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

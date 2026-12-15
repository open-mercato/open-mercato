import { createMemoryStrategy } from '@open-mercato/cache/strategies/memory'
import type { CacheStrategy } from '@open-mercato/cache'
import type { BulkImportSuppression, CommandLogMetadata, CommandRuntimeContext } from './types'
import type { QueuedCrudSideEffect } from '../data/engine'

export type CommandOperationStatus =
  | 'pending'
  | 'domain_committed'
  | 'logged'
  | 'completed'
  | 'rolled_back'

export type CommandOperationMode = 'execute' | 'redo' | 'undo'

export type CommandOperationFailureStage =
  | 'capture'
  | 'build_log'
  | 'persist_log'
  | 'mark_undone'
  | 'post_commit'

export type CommandOperationRecord = {
  operationId: string
  commandId: string
  mode: CommandOperationMode
  status: CommandOperationStatus
  tenantId: string | null
  organizationId: string | null
  sourceLogId?: string | null
  result?: unknown
  logEntryId?: string | null
  logEntry?: unknown | null
  logMetadata?: CommandLogMetadata | null
  input?: unknown
  pendingEffects?: QueuedCrudSideEffect[]
  cacheInvalidated?: boolean
  effectsDispatched?: boolean
  skipLog?: boolean
  skipCacheInvalidation?: boolean
  bulkImport?: BulkImportSuppression
  failureStage?: CommandOperationFailureStage | null
  lastError?: string | null
  updatedAt: string
}

export class CommandWriteRecoveryError extends Error {
  readonly code = 'COMMAND_WRITE_RECOVERY_REQUIRED'
  readonly operationId: string
  readonly commandId: string
  readonly mode: CommandOperationMode
  readonly stage: CommandOperationFailureStage
  readonly sourceLogId: string | null
  readonly reconciliationRequired = true as const

  constructor(params: {
    operationId: string
    commandId: string
    mode: CommandOperationMode
    stage: CommandOperationFailureStage
    sourceLogId?: string | null
    cause?: unknown
  }) {
    const causeMessage = params.cause instanceof Error ? params.cause.message : String(params.cause ?? 'Unknown failure')
    super(
      `Command ${params.commandId} (${params.mode}) committed domain changes before failing at ${params.stage} [operationId=${params.operationId}]: ${causeMessage}`,
      { cause: params.cause },
    )
    this.name = 'CommandWriteRecoveryError'
    this.operationId = params.operationId
    this.commandId = params.commandId
    this.mode = params.mode
    this.stage = params.stage
    this.sourceLogId = params.sourceLogId ?? null
  }
}

export function isCommandWriteRecoveryError(value: unknown): value is CommandWriteRecoveryError {
  return (
    value instanceof CommandWriteRecoveryError ||
    (!!value && typeof value === 'object' && (value as { code?: unknown }).code === 'COMMAND_WRITE_RECOVERY_REQUIRED')
  )
}

export interface CommandOperationStore {
  get(operationId: string): Promise<CommandOperationRecord | null>
  set(record: CommandOperationRecord): Promise<void>
}

const OPERATION_CACHE_PREFIX = 'om:cmd-op:'
const OPERATION_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const memoryFallbackStore = createMemoryStrategy({ defaultTtl: OPERATION_CACHE_TTL_MS })

function cloneSerializable<T>(value: T): T {
  if (value === undefined || value === null) return value
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return value
  }
}

function serializeRecordForCache(record: CommandOperationRecord): CommandOperationRecord {
  return {
    ...record,
    result: cloneSerializable(record.result),
    logEntry: cloneSerializable(record.logEntry),
    logMetadata: cloneSerializable(record.logMetadata),
    input: cloneSerializable(record.input),
    pendingEffects: record.pendingEffects?.map((effect) => ({
      action: effect.action,
      entity: cloneSerializable(effect.entity),
      identifiers: { ...effect.identifiers },
      syncOrigin: effect.syncOrigin ?? null,
      actorUserId: effect.actorUserId ?? null,
      events: effect.events
        ? { module: effect.events.module, entity: effect.events.entity, persistent: effect.events.persistent }
        : undefined,
      indexer: effect.indexer
        ? { entityType: effect.indexer.entityType }
        : undefined,
    })),
  }
}

export function createCacheBackedCommandOperationStore(cache?: CacheStrategy | null): CommandOperationStore {
  return createOperationStore(cache, '')
}

function createOperationStore(cache: CacheStrategy | null | undefined, prefix: string): CommandOperationStore {
  return {
    async get(operationId: string): Promise<CommandOperationRecord | null> {
      const key = prefix + operationId
      if (cache && typeof cache.get === 'function') {
        try {
          const cached = await cache.get(`${OPERATION_CACHE_PREFIX}${key}`)
          if (cached && typeof cached === 'object') {
            return cached as CommandOperationRecord
          }
        } catch {
          // fall back to in-memory copy
        }
      }
      return await memoryFallbackStore.get(key) as CommandOperationRecord | null
    },
    async set(record: CommandOperationRecord): Promise<void> {
      const key = prefix + record.operationId
      await memoryFallbackStore.set(key, record)
      if (cache && typeof cache.set === 'function') {
        try {
          await cache.set(`${OPERATION_CACHE_PREFIX}${key}`, serializeRecordForCache(record), {
            ttl: OPERATION_CACHE_TTL_MS,
          })
        } catch {
          // best-effort durable write to cache; in-memory record remains available
        }
      }
    },
  }
}

export function resolveOperationScope(ctx: CommandRuntimeContext) {
  return {
    tenantId: ctx.auth?.tenantId ?? ctx.tenantId ?? ctx.organizationScope?.tenantId ?? null,
    organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

export function resolveCommandOperationStore(ctx: CommandRuntimeContext): CommandOperationStore {
  try {
    const custom = ctx.container.resolve('commandOperationStore') as CommandOperationStore | undefined
    if (custom && typeof custom.get === 'function' && typeof custom.set === 'function') {
      return custom
    }
  } catch {
    // optional DI registration
  }
  let cache: CacheStrategy | null = null
  try {
    cache = (ctx.container.resolve('cache') as CacheStrategy) ?? null
  } catch {
    cache = null
  }
  const scope = resolveOperationScope(ctx)
  return createOperationStore(cache, JSON.stringify([scope.tenantId, scope.organizationId]) + ':')
}

export function clearMemoryCommandOperationStore(): void {
  void memoryFallbackStore.clear()
}

import { isEncryptedReadEnabled } from '@open-mercato/shared/lib/encryption/readGate'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { raw, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type SelectQueryBuilder } from 'kysely'
import { omitAuditAddressValues, requiresAuditPayloadViewer } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { z } from 'zod'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import {
  actionLogCreateSchema,
  actionLogListQuerySchema,
  uuid,
  type ActionLogCreateInput,
  type ActionLogListQuery,
  type ActionLogScopedFilters,
} from '@open-mercato/core/modules/audit_logs/data/validators'
import { isRecord } from '@open-mercato/core/modules/audit_logs/lib/changeRows'
import {
  ACTION_LOG_FILTER_TYPES,
  type ActionLogFilterType,
  deriveActionLogProjection,
} from '@open-mercato/core/modules/audit_logs/lib/projections'
import { buildEncryptionAad, decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { canResolveServiceReadDeks, resolveServiceReadDeks } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  TenantDataEncryptionService,
  parseDecryptedFieldValue,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { toOptionalString } from '@open-mercato/shared/lib/string/coerce'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  applyReadScopeToKysely,
  normalizeReadScopeData,
  type ReadScope,
  type ReadScopeData,
} from '@open-mercato/shared/lib/auth/readScope'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { PrivacyRecordRef, PrivacyScope } from '@open-mercato/shared/modules/privacy'
import {
  ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY,
  actionLogBelongsToSubject,
  canonicalizeActorSubject,
} from '@open-mercato/shared/lib/commands/actor-subject'
import {
  type ActionLogPruneClassification,
  isEncryptedActionLogEnvelope,
  isProtectedActionLogCommandId,
  isProtectedActionLogResourceKind,
} from '@open-mercato/core/modules/audit_logs/lib/retentionEvidence'

const logger = createLogger('audit_logs').child({ component: 'action-log-service' })

const DEFAULT_LIST_PAGE_SIZE = 50

type ParsedActionLogListQuery = z.infer<typeof actionLogListQuerySchema>

let validationWarningLogged = false
let runtimeValidationAvailable: boolean | null = null
let decryptionWarningLogged = false

const isZodRuntimeMissing = (err: unknown) => err instanceof TypeError && typeof err.message === 'string' && err.message.includes('_zod')

const SORT_FIELDS = {
  createdAt: 'action_logs.created_at',
} as const
const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/
// Mirrors what `uuid` (`data/validators.ts`) accepts — versions 1-8 plus the nil and
// max UUIDs — and is used only when the zod runtime is unavailable, so the actor
// sanitizer can never reject a value `actionLogCreateSchema` would have accepted.
export const SCHEMA_UUID_REGEX = /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/
const SYSTEM_ACTOR_PREFIX = 'system:'
// `context.systemActor` names the automated principal behind an entry; `context.source`
// (read by `deriveActionLogSource`) names the channel it arrived through. They are
// siblings on purpose and never contradict each other: an entry carrying `systemActor`
// has a null actor column, which already derives the `system` source.
const SYSTEM_ACTOR_CONTEXT_KEY = 'systemActor'
const SYSTEM_ACTOR_REFERENCE_MAX_LENGTH = 255
const REPLAY_QUERY_BATCH_SIZE = 100
export const REPLAY_ENCRYPTED_SCAN_MAX_PAGES = 10
export const CORRELATION_LIST_MAX_PAGE_SIZE = 100
const CORRELATION_KEY_MAX_LENGTH = 300
const CORRELATION_KEYS_MAX_COUNT = 100
const PRUNE_SCAN_PAGE_MIN = 100
const PRUNE_SCAN_PAGE_MAX = 1000
export const DEFAULT_PRUNE_MAX_SCAN_PAGES = 10

export type ActionLogPruneScanCursor = {
  createdAtText: string | null
  createdAt: string | null
  id: string
}

export type ActionLogPruneOptions = {
  dryRun: boolean
  limit: number
  cursor?: ActionLogPruneScanCursor | null
  maxScanPages?: number
  deadlineMs?: number
  clock?: () => number
}

export type ActionLogPruneResult = {
  deleted: number
  anonymized: number
  done: boolean
  nextCursor?: ActionLogPruneScanCursor | null
}

function normalizeActionLogPruneCursor(
  cursor: ActionLogPruneScanCursor | null | undefined,
): ActionLogPruneScanCursor | null {
  if (!cursor || typeof cursor !== 'object') return null
  if (typeof cursor.id !== 'string' || cursor.id.trim().length === 0) return null
  const createdAtText = typeof cursor.createdAtText === 'string' && cursor.createdAtText.trim().length > 0
    ? cursor.createdAtText.trim()
    : null
  let createdAt: string | null = null
  if (typeof cursor.createdAt === 'string' && cursor.createdAt.trim().length > 0) {
    const parsed = new Date(cursor.createdAt)
    if (!Number.isNaN(parsed.getTime())) {
      createdAt = parsed.toISOString()
    }
  }
  return {
    createdAtText,
    createdAt,
    id: cursor.id.trim(),
  }
}

function actionLogPruneCursorFromRow(row: {
  id: string
  created_at?: Date | string | null
  created_at_text?: string | null
}): ActionLogPruneScanCursor {
  const createdAtText = typeof row.created_at_text === 'string' && row.created_at_text.length > 0
    ? row.created_at_text
    : null
  let createdAt: string | null = null
  if (row.created_at instanceof Date && !Number.isNaN(row.created_at.getTime())) {
    createdAt = row.created_at.toISOString()
  } else if (typeof row.created_at === 'string' && row.created_at.length > 0) {
    const parsed = new Date(row.created_at)
    if (!Number.isNaN(parsed.getTime())) {
      createdAt = parsed.toISOString()
    }
  }
  return {
    createdAtText,
    createdAt,
    id: row.id,
  }
}

function actionLogPruneCursorsEqual(
  left: ActionLogPruneScanCursor | null,
  right: ActionLogPruneScanCursor | null,
): boolean {
  if (!left || !right) return false
  return (
    left.id === right.id
    && left.createdAtText === right.createdAtText
    && left.createdAt === right.createdAt
  )
}

type ApiKeyReplayEntryKind = 'canonical' | 'legacy' | 'invalid'

function toNullableUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_REGEX.test(value) ? value : null
}

function isSchemaUuid(value: string): boolean {
  if (runtimeValidationAvailable === false) return SCHEMA_UUID_REGEX.test(value)

  try {
    return uuid.safeParse(value).success
  } catch (err) {
    if (isZodRuntimeMissing(err)) runtimeValidationAvailable = false
    return SCHEMA_UUID_REGEX.test(value)
  }
}

function readActorCandidate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeActorUserId(value: unknown): string | null {
  const canonical = canonicalizeActorSubject(value)
  return canonical && isSchemaUuid(canonical.storageId) ? canonical.storageId : null
}

function toSystemActorReference(candidate: string): string | null {
  if (!candidate.startsWith(SYSTEM_ACTOR_PREFIX)) return null
  if (candidate.length === SYSTEM_ACTOR_PREFIX.length) return null
  return candidate.slice(0, SYSTEM_ACTOR_REFERENCE_MAX_LENGTH)
}

type ActionLogProjectionBackfillOptions = {
  batchSize?: number
  force?: boolean
  logger?: (message: string) => void
  organizationId?: string | null
  tenantId?: string | null
}

export type ActionLogProjectionBackfillResult = {
  errors: number
  scanned: number
  skipped: number
  updated: number
}

type BackfillRow = {
  action_label: string | null
  action_type: string | null
  actor_user_id: string | null
  changed_fields: string[] | null
  changes_json: Record<string, unknown> | null
  command_id: string
  correlation_keys: string[] | null
  context_json: Record<string, unknown> | null
  created_at: Date
  id: string
  organization_id: string | null
  primary_changed_field: string | null
  snapshot_before: unknown | null
  source_key: string | null
  tenant_id: string | null
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }

  return null
}

function readRecord(record: Record<string, unknown>, ...keys: string[]): Record<string, unknown> | null {
  for (const key of keys) {
    const value = record[key]
    if (isRecord(value)) return value
  }

  return null
}

function readValue(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
  }

  return undefined
}

function readStringArray(record: Record<string, unknown>, ...keys: string[]): string[] | null {
  for (const key of keys) {
    const value = record[key]
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === 'string')
    }
  }

  return null
}

function stringArraysEqual(left: string[] | null, right: string[]): boolean {
  if (!Array.isArray(left)) return false
  if (left.length !== right.length) return false

  return left.every((value, index) => value === right[index])
}

export type AuditHistoryOrganizationScope =
  | { mode: 'exact'; organizationId: string | null }
  | { mode: 'tenant-level-fallback'; organizationIds: readonly string[] | 'all-authorized' }

export type AuditHistoryResource = {
  tenantId: string
  resourceKind: string
  resourceId: string
}

type AuditHistoryQuery = AuditHistoryResource & { organization: AuditHistoryOrganizationScope }

type AuditHistoryRow = {
  id: string
  tenant_id: string | null
  organization_id: string | null
  resource_kind: string | null
  resource_id: string | null
  actor_user_id: string | null
  deleted_at: Date | null
  created_at: Date
  changes_json: unknown
  snapshot_before: unknown
  snapshot_after: unknown
}

type PrivacyActionLogDatabase = {
  action_logs: AuditHistoryRow & {
    parent_resource_id: string | null
    related_resource_id: string | null
    command_id: string
    command_payload: unknown
    context_json: unknown
    undo_token: string | null
    execution_state: ActionLog['executionState']
    stripped_at: Date | null
  }
}

export type AuditHistoryEntry = {
  id: string
  actorUserId: string | null
  createdAt: Date
  changesJson: Record<string, unknown> | null
  snapshotBefore: Record<string, unknown> | null
  snapshotAfter: Record<string, unknown> | null
}

export type ActionLogHistoryService = Pick<
  ActionLogService,
  'findLatestResourceHistory' | 'findLatestActorHistory' | 'findResourceHistoryById'
>

function readAuditHistoryRecord(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === 'string' ? parseDecryptedFieldValue(value) : value
  return isRecord(parsed) ? parsed : null
}

export class ActionLogService {
  readonly recoveryTransactionVersion = '1' as const

  async findForRecovery(id: string, scope: { tenantId: string; organizationId: string | null }, em: EntityManager): Promise<ActionLog | null> {
    if (!em.isInTransaction()) throw new Error('[internal] Recovery source read requires an owned transaction')
    return findOneWithDecryption(em, ActionLog, { id, ...scope, strippedAt: null, deletedAt: null }, undefined, { ...scope, encryptionService: this.tenantEncryptionService ?? null })
  }

  constructor(
    private readonly em: EntityManager,
    private readonly tenantEncryptionService?: TenantDataEncryptionService,
  ) {}

  /** @internal Reads a bounded page in the caller's transaction for replay-safe resource retention. */
  async listReplayableResourceLogPage(
    em: EntityManager,
    { tenantId, resourceKind, afterId, limit }: {
      tenantId: string
      resourceKind: string
      afterId?: string
      limit: number
    },
  ): Promise<Pick<ActionLog, 'id' | 'commandId' | 'executionState' | 'undoToken' | 'deletedAt'
    | 'snapshotBefore' | 'snapshotAfter' | 'commandPayload'>[]> {
    return findWithDecryption(
      em,
      ActionLog,
      {
        tenantId,
        resourceKind,
        deletedAt: null,
        $or: [
          { executionState: { $in: ['undoing', 'undone', 'redoing'] } },
          { executionState: 'done', undoToken: { $ne: null } },
        ],
        ...(afterId ? { id: { $gt: afterId } } : {}),
      },
      {
        fields: ['id', 'commandId', 'executionState', 'undoToken', 'deletedAt', 'snapshotBefore', 'snapshotAfter', 'commandPayload'],
        limit: Math.min(limit, REPLAY_QUERY_BATCH_SIZE),
        orderBy: { id: 'asc' },
        disableIdentityMap: true,
      },
      { tenantId },
    )
  }

  private async decryptEntryPayload<T extends Record<string, unknown>>(
    entry: T,
    options?: { throwOnFailure?: boolean },
  ): Promise<T> {
    if (!isEncryptedReadEnabled(this.tenantEncryptionService)) return entry

    try {
      const tenantId = readString(entry, 'tenantId', 'tenant_id')
      const organizationId = readString(entry, 'organizationId', 'organization_id')
      const deks = await resolveServiceReadDeks(this.tenantEncryptionService, tenantId)
      const deepDecrypt = (value: unknown, fieldHint?: string): unknown => {
        if (!deks.length) return value
        if (typeof value === 'string' && isEncryptedPayloadShape(value)) {
          const aad = fieldHint && tenantId
            ? buildEncryptionAad({ keyId: tenantId, entityId: 'audit_logs:action_log', field: fieldHint })
            : undefined
          for (const dek of deks) {
            const decrypted = decryptWithAesGcm(value, dek.key, aad ? { aad } : undefined)
              ?? (aad ? decryptWithAesGcm(value, dek.key) : null)
            if (decrypted !== null) return parseDecryptedFieldValue(decrypted)
          }
          return value
        }
        if (Array.isArray(value)) return value.map((item) => deepDecrypt(item, fieldHint))
        if (value && typeof value === 'object') {
          const copy: Record<string, unknown> = {}
          for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            copy[key] = deepDecrypt(item, key)
          }
          return copy
        }
        return value
      }

      const decrypted = await this.tenantEncryptionService.decryptEntityPayload(
        'audit_logs:action_log',
        entry,
        tenantId,
        organizationId,
        { em: this.em },
      )

      const merged = {
        ...entry,
        ...decrypted,
      } as Record<string, unknown>

      // Audit log jsonb columns are encrypted as JSON-stringified payloads. After the
      // service-level `decryptEntityPayload` call (which now returns raw strings —
      // see issue #1810 follow-up), reattach the structured shape via
      // `parseDecryptedFieldValue` before running the recursive `deepDecrypt` walk
      // so nested encrypted strings inside payload objects/arrays are handled.
      const restoreJson = (value: unknown): unknown =>
        typeof value === 'string' ? parseDecryptedFieldValue(value) : value

      merged.changesJson = deepDecrypt(restoreJson(merged.changesJson ?? merged.changes_json ?? entry.changesJson ?? entry.changes_json))
      merged.changes_json = merged.changesJson
      merged.snapshotBefore = deepDecrypt(restoreJson(merged.snapshotBefore ?? merged.snapshot_before ?? entry.snapshotBefore ?? entry.snapshot_before))
      merged.snapshot_before = merged.snapshotBefore
      merged.snapshotAfter = deepDecrypt(restoreJson(merged.snapshotAfter ?? merged.snapshot_after ?? entry.snapshotAfter ?? entry.snapshot_after))
      merged.snapshot_after = merged.snapshotAfter
      merged.commandPayload = deepDecrypt(restoreJson(merged.commandPayload ?? merged.command_payload ?? entry.commandPayload ?? entry.command_payload))
      merged.command_payload = merged.commandPayload
      merged.contextJson = deepDecrypt(restoreJson(merged.contextJson ?? merged.context_json ?? entry.contextJson ?? entry.context_json))
      merged.context_json = merged.contextJson

      return merged as T
    } catch (err) {
      if (options?.throwOnFailure || isEncryptionUnavailableError(err)) throw err
      if (!decryptionWarningLogged) {
        decryptionWarningLogged = true
        logger.warn('Failed to decrypt action log entry', { err })
      }
      return entry
    }
  }

  private async decryptDetachedEntry(entry: ActionLog): Promise<ActionLog> {
    const detached = { ...(entry as unknown as Record<string, unknown>) }
    return await this.decryptEntryPayload(detached) as unknown as ActionLog
  }

  async log(input: ActionLogCreateInput, transactionalEm?: EntityManager): Promise<ActionLog | null> {
    const data = this.parseCreateInput(input)
    const operationEm = transactionalEm ?? this.em.fork()
    const log = this.createLogEntity(operationEm, data)
    await operationEm.persist(log).flush()
    return this.decryptDetachedEntry(log)
  }

  async updateTransactionalContext(
    input: { id: string; tenantId: string; organizationId: string | null; context: Record<string, unknown> },
    em: EntityManager,
  ): Promise<boolean> {
    if (!em.isInTransaction()) return false
    const { id, tenantId, organizationId, context } = input
    const entry = await findOneWithDecryption(em, ActionLog, { id, tenantId, organizationId }, undefined, {
      tenantId, organizationId, encryptionService: this.tenantEncryptionService,
    })
    if (!entry) return false
    entry.contextJson = context
    await em.flush()
    return true
  }

  private parseCreateInput(input: ActionLogCreateInput): ActionLogCreateInput {
    const sanitized = this.sanitizeActor(input)
    let data: ActionLogCreateInput
    const schema = actionLogCreateSchema as typeof actionLogCreateSchema & { _zod?: unknown }
    const canValidate = Boolean(schema && typeof schema.parse === 'function')
    const shouldValidate = canValidate && runtimeValidationAvailable !== false

    if (shouldValidate) {
      try {
        data = schema.parse(sanitized)
        runtimeValidationAvailable = true
      } catch (err) {
        if (!isZodRuntimeMissing(err) && !validationWarningLogged) {
          validationWarningLogged = true
          logger.warn('Falling back to permissive action log payload parser', { err })
        }
        if (isZodRuntimeMissing(err)) runtimeValidationAvailable = false
        data = this.normalizeInput(sanitized)
      }
    } else {
      data = this.normalizeInput(sanitized)
    }

    return data
  }

  private sanitizeActor(input: ActionLogCreateInput): ActionLogCreateInput {
    if (!input) return input
    const candidate = readActorCandidate(input.actorUserId)
    const actor = canonicalizeActorSubject(candidate)
    const actorUserId = actor?.storageId ?? null
    const systemActorReference = candidate && !actorUserId ? toSystemActorReference(candidate) : null

    if (actor) {
      const context = isRecord(input.context) ? { ...input.context } : {}
      context[ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY] = actor.subject
      return { ...input, actorUserId, context }
    }

    if (!systemActorReference) return { ...input, actorUserId: null }

    const context = isRecord(input.context) ? { ...input.context } : {}
    if (context[SYSTEM_ACTOR_CONTEXT_KEY] === undefined) {
      context[SYSTEM_ACTOR_CONTEXT_KEY] = systemActorReference
    }

    return { ...input, actorUserId, context }
  }

  private createLogEntity(fork: EntityManager, data: ActionLogCreateInput): ActionLog {
    const projection = deriveActionLogProjection({
      actorUserId: data.actorUserId ?? null,
      actionLabel: data.actionLabel ?? null,
      changes: isRecord(data.changes) ? data.changes : null,
      commandId: data.commandId,
      context: isRecord(data.context) ? data.context : null,
      snapshotBefore: data.snapshotBefore,
    })

    return fork.create(ActionLog, {
      tenantId: data.tenantId ?? null,
      organizationId: data.organizationId ?? null,
      actorUserId: data.actorUserId ?? null,
      onBehalfOfUserId: data.onBehalfOfUserId ?? null,
      commandId: data.commandId,
      actionLabel: data.actionLabel ?? null,
      actionType: projection.actionType,
      resourceKind: data.resourceKind ?? null,
      resourceId: data.resourceId ?? null,
      parentResourceKind: data.parentResourceKind ?? null,
      parentResourceId: data.parentResourceId ?? null,
      relatedResourceKind: toOptionalString(data.relatedResourceKind) ?? null,
      relatedResourceId: toOptionalString(data.relatedResourceId) ?? null,
      executionState: data.executionState ?? 'done',
      undoToken: data.undoToken ?? null,
      commandPayload: data.commandPayload ?? null,
      snapshotBefore: data.snapshotBefore ?? null,
      snapshotAfter: data.snapshotAfter ?? null,
      changesJson: isRecord(data.changes) ? data.changes : null,
      changedFields: projection.changedFields,
      primaryChangedField: projection.primaryChangedField,
      correlationKeys: projection.correlationKeys,
      contextJson: isRecord(data.context) ? data.context : null,
      sourceKey: projection.sourceKey,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  }

  private normalizeInput(input: Partial<ActionLogCreateInput> | null | undefined): ActionLogCreateInput {
    if (!input) {
      return {
        tenantId: null,
        organizationId: null,
        actorUserId: null,
        onBehalfOfUserId: null,
        commandId: 'unknown',
        actionLabel: undefined,
        resourceKind: undefined,
        resourceId: undefined,
        relatedResourceKind: null,
        relatedResourceId: null,
        executionState: 'done',
        undoToken: undefined,
        commandPayload: undefined,
        snapshotBefore: undefined,
        snapshotAfter: undefined,
        changes: undefined,
        context: undefined,
      }
    }

    const normalizeRecordLike = (value: unknown): ActionLogCreateInput['changes'] => {
      if (value === null) return null
      if (Array.isArray(value)) return value
      if (typeof value === 'object') return value as Record<string, unknown>
      return undefined
    }

    const normalizeContext = (value: unknown) => (
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined
    )

    return {
      tenantId: toNullableUuid(input.tenantId),
      organizationId: toNullableUuid(input.organizationId),
      actorUserId: normalizeActorUserId(input.actorUserId),
      onBehalfOfUserId: toNullableUuid(input.onBehalfOfUserId),
      commandId: typeof input.commandId === 'string' && input.commandId.length > 0 ? input.commandId : 'unknown',
      actionLabel: toOptionalString(input.actionLabel) ?? undefined,
      resourceKind: toOptionalString(input.resourceKind) ?? undefined,
      resourceId: toOptionalString(input.resourceId) ?? undefined,
      parentResourceKind: toOptionalString(input.parentResourceKind) ?? null,
      parentResourceId: toOptionalString(input.parentResourceId) ?? null,
      relatedResourceKind: toOptionalString(input.relatedResourceKind) ?? null,
      relatedResourceId: toOptionalString(input.relatedResourceId) ?? null,
      executionState: input.executionState === 'undone' || input.executionState === 'failed' ? input.executionState : 'done',
      undoToken: toOptionalString(input.undoToken) ?? undefined,
      commandPayload: input.commandPayload,
      snapshotBefore: input.snapshotBefore,
      snapshotAfter: input.snapshotAfter,
      changes: normalizeRecordLike(input.changes),
      context: normalizeContext(input.context),
    }
  }

  private parseListQuery(query: Partial<ActionLogListQuery>) {
    return actionLogListQuerySchema.parse({
      ...query,
    })
  }

  private resolveActorUserIds(parsed: ParsedActionLogListQuery): string[] {
    const values = [...(parsed.actorUserIds ?? [])]
    if (parsed.actorUserId) values.push(parsed.actorUserId)

    return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
  }

  private resolveFieldNames(parsed: ParsedActionLogListQuery): string[] {
    const values = [...(parsed.fieldNames ?? [])]
    if (parsed.fieldName) values.push(parsed.fieldName)

    return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
  }

  private resolveActionTypes(parsed: ParsedActionLogListQuery): ActionLogFilterType[] {
    const values = [...(parsed.actionTypes ?? [])]
    if (parsed.actionType) values.push(parsed.actionType)

    return Array.from(new Set(values))
      .filter((value): value is ActionLogFilterType => ACTION_LOG_FILTER_TYPES.includes(value as ActionLogFilterType))
  }

  private resolvePagination(parsed: ParsedActionLogListQuery): { page: number; pageSize: number; offset: number; limit: number } {
    const pageSize = parsed.pageSize ?? parsed.limit ?? DEFAULT_LIST_PAGE_SIZE
    const page = parsed.page ?? 1
    const offset = parsed.offset ?? (page - 1) * pageSize
    return { page, pageSize, offset, limit: pageSize }
  }

  private async loadEntries(scope: ReadScopeData, parsed: ParsedActionLogListQuery, options?: { paginate?: boolean }) {
    let query = (this.buildListQuery(scope, parsed) as any).select('action_logs.id as id')

    if (options?.paginate !== false) {
      const { limit, offset } = this.resolvePagination(parsed)
      query = query.limit(limit).offset(offset)
    }

    const rows = await query.execute()
    const ids = rows.map((row: any) => row.id).filter(Boolean)
    if (ids.length === 0) return []

    const managedEntries = await this.em.find(ActionLog, {
      id: { $in: ids } as any,
      deletedAt: null,
    })
    const results = await Promise.all(managedEntries.map((entry) => this.decryptDetachedEntry(entry)))

    const byId = new Map(results.map((entry: any) => [entry.id, entry]))
    const entries = ids
      .map((id: any) => byId.get(id))
      .filter((entry: any): entry is ActionLog => Boolean(entry))
    const apiKeyActor = parsed.actorSubject ? canonicalizeActorSubject(parsed.actorSubject) : null
    if (apiKeyActor?.kind !== 'api_key') return entries
    return entries.filter((entry: ActionLog) => (
      this.classifyApiKeyReplayEntry(entry, apiKeyActor.subject) !== 'invalid'
    ))
  }

  private buildListQuery(scope: ReadScopeData, parsed: ParsedActionLogListQuery): any {
    let query = (this.em.getKysely<any>() as any)
      .selectFrom('action_logs')
      .selectAll()
      .where('action_logs.deleted_at', 'is', null) as any

    query = applyReadScopeToKysely(query, scope, {
      tenantColumn: 'action_logs.tenant_id',
      organizationColumn: 'action_logs.organization_id',
    })

    const ids = Array.from(new Set(parsed.ids ?? []))
    if (ids.length > 0) query = query.where('action_logs.id', 'in', ids)

    if (parsed.actorSubject) {
      const actor = canonicalizeActorSubject(parsed.actorSubject)
      if (!actor) return query.where(sql<boolean>`false`)
      query = query.where('action_logs.actor_user_id', '=', actor.storageId)
      if (actor.kind === 'api_key') {
        query = query.where(sql<boolean>`(
          action_logs.context_json is null
          or jsonb_typeof(action_logs.context_json) = 'string'
          or (
            jsonb_typeof(action_logs.context_json) = 'object'
            and (
              not jsonb_exists(action_logs.context_json, ${ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY})
              or action_logs.context_json ->> ${ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY} = ${actor.subject}
            )
          )
        )`)
      }
    }

    const actorUserIds = this.resolveActorUserIds(parsed)
    if (actorUserIds.length === 1) query = query.where('action_logs.actor_user_id', '=', actorUserIds[0])
    if (actorUserIds.length > 1) query = query.where('action_logs.actor_user_id', 'in', actorUserIds)

    if (parsed.includeRelated && parsed.resourceKind && parsed.resourceId) {
      query = query.where((eb: any) =>
        eb.or([
          eb.and([
            eb('action_logs.resource_kind', '=', parsed.resourceKind),
            eb('action_logs.resource_id', '=', parsed.resourceId),
          ]),
          eb.and([
            eb('action_logs.parent_resource_kind', '=', parsed.resourceKind),
            eb('action_logs.parent_resource_id', '=', parsed.resourceId),
          ]),
          eb.and([
            eb('action_logs.related_resource_kind', '=', parsed.resourceKind),
            eb('action_logs.related_resource_id', '=', parsed.resourceId),
          ]),
        ])
      )
    } else {
      if (parsed.resourceKind) query = query.where('action_logs.resource_kind', '=', parsed.resourceKind)
      if (parsed.resourceId) query = query.where('action_logs.resource_id', '=', parsed.resourceId)
    }

    if (parsed.undoableOnly) {
      query = query
        .where('action_logs.undo_token', 'is not', null)
        .where('action_logs.stripped_at', 'is', null)
    }
    if (parsed.before) query = query.where('action_logs.created_at', '<', parsed.before)
    if (parsed.after) query = query.where('action_logs.created_at', '>', parsed.after)

    const fieldNames = this.resolveFieldNames(parsed)
    if (fieldNames.length) {
      const requestedFields = sql`array[${sql.join(fieldNames)}]::text[]`
      query = query.where(sql<boolean>`(
        action_logs.changed_fields && ${requestedFields}
        or (action_logs.changed_fields is null and (
          action_logs.primary_changed_field = any(${requestedFields})
          or (jsonb_typeof(action_logs.changes_json) = 'object'
            and jsonb_exists_any(action_logs.changes_json, ${requestedFields}))
        ))
      )`)
    }

    const correlationKeys = Array.from(new Set(parsed.correlationKeys ?? []))
    if (correlationKeys.length > 0) {
      query = query.where(sql<boolean>`action_logs.correlation_keys && array[${sql.join(correlationKeys)}]::text[]`)
    }

    const actionTypes = this.resolveActionTypes(parsed)
    if (actionTypes.length === 1) query = query.where('action_logs.action_type', '=', actionTypes[0])
    if (actionTypes.length > 1) query = query.where('action_logs.action_type', 'in', actionTypes)

    if (parsed.sortField === 'user') {
      query = query.leftJoin('users as audit_actor', 'audit_actor.id', 'action_logs.actor_user_id')
    }

    const sortDir = parsed.sortDir === 'asc' ? 'asc' : 'desc'
    switch (parsed.sortField) {
      case 'user':
        query = query.orderBy(sql`coalesce(nullif(audit_actor.name, ''), audit_actor.email, '')`, sortDir)
        break
      case 'action':
        query = query.orderBy(sql`coalesce(action_logs.action_type, '')`, sortDir)
        break
      case 'field':
        query = query.orderBy(sql`coalesce(action_logs.primary_changed_field, '')`, sortDir)
        break
      case 'source':
        query = query.orderBy(sql`coalesce(action_logs.source_key, '')`, sortDir)
        break
      case 'createdAt':
      default:
        query = query.orderBy(SORT_FIELDS.createdAt, sortDir)
        query = query.orderBy('action_logs.id', sortDir)
        return query
    }

    query = query.orderBy('action_logs.created_at', 'desc')
    query = query.orderBy('action_logs.id', 'desc')
    return query
  }

  /**
   * Parses scoped filters together with the scope's ids, so a non-UUID tenant or
   * organization id fails with the same `ZodError` paths (`tenantId` / `organizationId`)
   * as the deprecated `list`.
   */
  private parseScopedQuery(scope: ReadScopeData, filters: ActionLogScopedFilters): ParsedActionLogListQuery {
    const data = normalizeReadScopeData(scope)
    if (data.kind === 'none') return this.parseListQuery({ ...filters, tenantId: undefined, organizationId: undefined })
    const tenantId = data.kind === 'tenant' ? data.tenantId : undefined
    const organizationIds = data.organizations.kind === 'some' ? data.organizations.ids : [undefined]
    const [firstOrganizationId, ...otherOrganizationIds] = organizationIds
    const parsed = this.parseListQuery({ ...filters, tenantId, organizationId: firstOrganizationId })
    for (const organizationId of otherOrganizationIds) {
      actionLogListQuerySchema.pick({ organizationId: true }).parse({ organizationId })
    }
    return parsed
  }

  private scopeFromListQuery(parsed: ParsedActionLogListQuery): ReadScopeData {
    const organizations = parsed.organizationId
      ? { kind: 'some' as const, ids: [parsed.organizationId] as [string] }
      : { kind: 'all' as const }
    return parsed.tenantId
      ? { kind: 'tenant', tenantId: parsed.tenantId, organizations }
      : { kind: 'allTenants', organizations }
  }

  private async countWithScope(scope: ReadScopeData, parsed: ParsedActionLogListQuery): Promise<number> {
    if (normalizeReadScopeData(scope).kind === 'none') return 0
    const row = await (this.buildListQuery(scope, parsed) as any)
      .clearSelect()
      .clearOrderBy()
      .select(sql<string>`count(*)`.as('count'))
      .executeTakeFirst()

    if (!row) return 0
    const rawCount = row.count ?? 0
    return typeof rawCount === 'number' ? rawCount : Number.parseInt(rawCount, 10) || 0
  }

  private async listWithScope(
    scope: ReadScopeData,
    parsed: ParsedActionLogListQuery,
    countEntries: () => Promise<number> = () => this.countWithScope(scope, parsed),
  ) {
    const { page, pageSize } = this.resolvePagination(parsed)
    if (normalizeReadScopeData(scope).kind === 'none') {
      return { items: [] as ActionLog[], total: 0, page, pageSize, totalPages: 1 }
    }
    const [items, total] = await Promise.all([
      this.loadEntries(scope, parsed),
      countEntries(),
    ])
    const totalPages = Math.max(1, Math.ceil((total || 0) / (pageSize || 1)))
    return { items, total, page, pageSize, totalPages }
  }

  /**
   * True when a subclass customized the deprecated `list` or `count`; reads that used to go
   * through `list` keep doing so for the compatibility window.
   */
  private overridesDeprecatedReads(): boolean {
    return this.list !== ActionLogService.prototype.list || this.count !== ActionLogService.prototype.count
  }

  /**
   * Lists action-log entries inside `scope`. `none` returns an empty page without querying.
   */
  async listScoped(scope: ReadScope, filters: ActionLogScopedFilters = {}) {
    return this.listWithScope(scope, this.parseScopedQuery(scope, filters))
  }

  /**
   * Counts action-log entries inside `scope`. `none` returns `0` without querying.
   */
  async countScoped(scope: ReadScope, filters: ActionLogScopedFilters = {}) {
    return this.countWithScope(scope, this.parseScopedQuery(scope, filters))
  }

  /**
   * @deprecated Use `countScoped(scope, filters)`. Optional `tenantId` / `organizationId`
   * read as "no restriction". Removed no earlier than 0.13.0.
   * earliest-removal=0.13.0
   */
  async count(query: Partial<ActionLogListQuery>) {
    const parsed = this.parseListQuery(query)
    return this.countWithScope(this.scopeFromListQuery(parsed), parsed)
  }

  /**
   * @deprecated Use `listScoped(scope, filters)`. Optional `tenantId` / `organizationId`
   * read as "no restriction". Removed no earlier than 0.13.0.
   * earliest-removal=0.13.0
   */
  async list(query: Partial<ActionLogListQuery>) {
    const parsed = this.parseListQuery(query)
    return this.listWithScope(this.scopeFromListQuery(parsed), parsed, () => this.count(parsed))
  }

  async listByCorrelationKeys(params: {
    tenantId: string
    organizationId: string
    keys: string[]
    page?: number
    pageSize?: number
  }) {
    const keys = Array.from(new Set(params.keys.map((key) => key.trim())))
      .filter((key) => key.length > 0 && key.length <= CORRELATION_KEY_MAX_LENGTH)
      .slice(0, CORRELATION_KEYS_MAX_COUNT)
    const page = params.page && params.page > 0 ? Math.floor(params.page) : 1
    const pageSize = Math.min(CORRELATION_LIST_MAX_PAGE_SIZE, params.pageSize && params.pageSize > 0 ? Math.floor(params.pageSize) : 50)
    if (!params.tenantId || !params.organizationId || keys.length === 0) {
      return { items: [] as ActionLog[], total: 0, page, pageSize, totalPages: 1 }
    }
    if (this.overridesDeprecatedReads()) {
      return this.list({
        tenantId: params.tenantId,
        organizationId: params.organizationId,
        correlationKeys: keys,
        page,
        pageSize,
      })
    }
    const scope: ReadScopeData = {
      kind: 'tenant',
      tenantId: params.tenantId,
      organizations: { kind: 'some', ids: [params.organizationId] },
    }
    return this.listWithScope(scope, this.parseScopedQuery(scope, { correlationKeys: keys, page, pageSize }))
  }

  private classifyApiKeyReplayEntry(entry: ActionLog, actorSubject: string): ApiKeyReplayEntryKind {
    if (entry.contextJson === null || entry.contextJson === undefined) return 'legacy'
    if (!isRecord(entry.contextJson)) return 'invalid'
    if (!Object.prototype.hasOwnProperty.call(entry.contextJson, ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY)) {
      return 'legacy'
    }
    return actionLogBelongsToSubject(entry, actorSubject) ? 'canonical' : 'invalid'
  }

  private async findLatestReplayEntry(
    actorUserId: string,
    filter: Record<string, unknown>,
    orderField: 'createdAt' | 'updatedAt',
  ): Promise<ActionLog | null> {
    const actor = canonicalizeActorSubject(actorUserId)
    if (!actor) return null
    const where: Record<string, unknown> = {
      actorUserId: actor.storageId,
      ...filter,
    }
    const orderBy = orderField === 'createdAt'
      ? { createdAt: 'desc' as const, id: 'desc' as const }
      : { updatedAt: 'desc' as const, id: 'desc' as const }

    if (actor.kind === 'user') {
      const entry = await this.em.findOne(ActionLog, where as FilterQuery<ActionLog>, { orderBy })
      return entry ? this.decryptDetachedEntry(entry) : null
    }

    if (isEncryptedReadEnabled(this.tenantEncryptionService)) {
      let legacyEntry: ActionLog | null = null
      let cursor: { id: string; orderedAt: Date } | null = null
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= REPLAY_ENCRYPTED_SCAN_MAX_PAGES) {
          logger.warn('Stopped encrypted API-key replay scan at the page limit', {
            maxRows: REPLAY_ENCRYPTED_SCAN_MAX_PAGES * REPLAY_QUERY_BATCH_SIZE,
            hasLegacyFallback: legacyEntry !== null,
          })
          return legacyEntry
        }
        const pageWhere: Record<string, unknown> = cursor
          ? {
              $and: [
                where,
                {
                  $or: [
                    { [orderField]: { $lt: cursor.orderedAt } },
                    { [orderField]: cursor.orderedAt, id: { $lt: cursor.id } },
                  ],
                },
              ],
            }
          : where
        const entries: ActionLog[] = await this.em.find(ActionLog, pageWhere as FilterQuery<ActionLog>, {
          limit: REPLAY_QUERY_BATCH_SIZE,
          orderBy,
        })
        for (const managedEntry of entries) {
          const entry = await this.decryptDetachedEntry(managedEntry)
          const entryKind = this.classifyApiKeyReplayEntry(entry, actor.subject)
          if (entryKind === 'canonical') return entry
          if (entryKind === 'legacy' && !legacyEntry) legacyEntry = entry
        }
        if (entries.length < REPLAY_QUERY_BATCH_SIZE) return legacyEntry
        const lastEntry: ActionLog | undefined = entries.at(-1)
        if (!lastEntry) return legacyEntry
        cursor = {
          id: String(lastEntry.id),
          orderedAt: orderField === 'createdAt' ? lastEntry.createdAt : lastEntry.updatedAt,
        }
      }
    }

    const canonicalEntry = await this.em.findOne(ActionLog, {
      ...where,
      [raw(`"context_json" ->> '${ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY}'`)]: actor.subject,
    } as FilterQuery<ActionLog>, { orderBy })
    if (canonicalEntry) {
      const entry = await this.decryptDetachedEntry(canonicalEntry)
      return this.classifyApiKeyReplayEntry(entry, actor.subject) === 'canonical'
        ? entry
        : null
    }

    const legacyEntry = await this.em.findOne(ActionLog, {
      ...where,
      [raw(`("context_json" is null or (jsonb_typeof("context_json") = 'object' and not jsonb_exists("context_json", '${ACTION_LOG_ACTOR_SUBJECT_CONTEXT_KEY}')))`)]: true,
    } as FilterQuery<ActionLog>, { orderBy })
    if (!legacyEntry) return null
    const entry = await this.decryptDetachedEntry(legacyEntry)
    return this.classifyApiKeyReplayEntry(entry, actor.subject) === 'legacy'
      ? entry
      : null
  }

  async latestUndoableForActor(actorUserId: string, scope: { tenantId?: string | null; organizationId?: string | null }) {
    const where: Record<string, unknown> = {
      undoToken: { $ne: null },
      executionState: { $in: ['done', 'undoing'] },
      strippedAt: null,
      deletedAt: null,
    }
    if (scope.tenantId) where.tenantId = scope.tenantId
    if (scope.organizationId) where.organizationId = scope.organizationId

    return this.findLatestReplayEntry(actorUserId, where, 'createdAt')
  }

  async claimForUndo(id: string, transactionalEm?: EntityManager): Promise<boolean> {
    const operationEm = transactionalEm ?? this.em
    const affected = await operationEm.nativeUpdate(
      ActionLog,
      { id, executionState: 'done', strippedAt: null, deletedAt: null },
      { executionState: 'undoing' },
    )
    return affected === 1
  }

  async releaseUndoClaim(id: string, transactionalEm?: EntityManager): Promise<boolean> {
    const operationEm = transactionalEm ?? this.em
    const affected = await operationEm.nativeUpdate(
      ActionLog,
      { id, executionState: 'undoing', deletedAt: null },
      { executionState: 'done' },
    )
    return affected === 1
  }

  async markUndone(id: string, traceInput?: ActionLogCreateInput, transactionalEm?: EntityManager) {
    const operationEm = transactionalEm ?? this.em.fork()
    const log = await operationEm.findOne(ActionLog, { id, deletedAt: null })
    if (!log) return null

    log.executionState = 'undone'
    log.undoToken = null

    const traceLog = traceInput ? this.createLogEntity(operationEm, this.parseCreateInput(traceInput)) : null
    if (traceLog) {
      operationEm.persist(traceLog)
    }

    await operationEm.flush()
    return this.decryptDetachedEntry(log)
  }

  async findByUndoToken(undoToken: string) {
    const entry = await this.em.findOne(ActionLog, { undoToken, strippedAt: null, deletedAt: null })
    return entry ? this.decryptDetachedEntry(entry) : null
  }

  async findById(id: string) {
    const entry = await this.em.findOne(ActionLog, { id, deletedAt: null })
    return entry ? this.decryptDetachedEntry(entry) : null
  }

  async findLatestResourceHistory(query: AuditHistoryQuery): Promise<AuditHistoryEntry | null> {
    return this.readResourceHistory(query, {})
  }

  async findLatestActorHistory(query: AuditHistoryQuery, actorUserId: string): Promise<AuditHistoryEntry | null> {
    if (!isSchemaUuid(actorUserId)) return null
    return this.readResourceHistory(query, { actorUserId })
  }

  async findResourceHistoryById(
    query: AuditHistoryResource & { organization: Extract<AuditHistoryOrganizationScope, { mode: 'exact' }> },
    id: string,
  ): Promise<AuditHistoryEntry | null> {
    if (query.organization?.mode !== 'exact' || !isSchemaUuid(id)) return null
    return this.readResourceHistory(query, { id })
  }

  private async readResourceHistory(
    query: AuditHistoryQuery,
    filters: { actorUserId?: string; id?: string },
  ): Promise<AuditHistoryEntry | null> {
    const { tenantId, resourceKind, resourceId, organization } = query
    if (!tenantId || !resourceKind || !resourceId || !organization) return null

    let lookup = this.em.getKysely<{ action_logs: AuditHistoryRow }>()
      .selectFrom('action_logs')
      .select(['id', 'tenant_id', 'organization_id', 'actor_user_id', 'created_at', 'changes_json', 'snapshot_before', 'snapshot_after'])
      .where('tenant_id', '=', tenantId)
      .where('resource_kind', '=', resourceKind)
      .where('resource_id', '=', resourceId)
      .where('deleted_at', 'is', null)

    switch (organization.mode) {
      case 'exact':
        if (organization.organizationId === undefined) return null
        lookup = organization.organizationId === null
          ? lookup.where('organization_id', 'is', null)
          : lookup.where('organization_id', '=', organization.organizationId)
        break
      case 'tenant-level-fallback':
        if (organization.organizationIds === 'all-authorized') {
          lookup = lookup.where('organization_id', 'is not', null)
        } else {
          if (!organization.organizationIds?.length) return null
          lookup = lookup.where('organization_id', 'in', organization.organizationIds)
        }
        break
      default:
        return null
    }

    if (filters.actorUserId) lookup = lookup.where('actor_user_id', '=', filters.actorUserId)
    lookup = filters.id ? lookup.where('id', '=', filters.id) : lookup.orderBy('created_at', 'desc')

    const row = await lookup.limit(1).executeTakeFirst()
    if (!row) return null

    const entry = { id: row.id, actorUserId: row.actor_user_id, createdAt: row.created_at }
    if (requiresAuditPayloadViewer(resourceKind)) {
      return { ...entry, changesJson: null, snapshotBefore: null, snapshotAfter: null }
    }
    try {
      const decrypted = await this.decryptEntryPayload({
        tenantId: row.tenant_id,
        organizationId: row.organization_id,
        changesJson: row.changes_json,
        snapshotBefore: row.snapshot_before,
        snapshotAfter: row.snapshot_after,
      }, { throwOnFailure: true })
      return omitAuditAddressValues(resourceKind, {
        ...entry,
        changesJson: readAuditHistoryRecord(decrypted.changesJson),
        snapshotBefore: readAuditHistoryRecord(decrypted.snapshotBefore),
        snapshotAfter: readAuditHistoryRecord(decrypted.snapshotAfter),
      })
    } catch (err) {
      if (isEncryptionUnavailableError(err)) throw err
      getTelemetryRuntime()?.reportError(new Error('[internal] Audit history payload could not be decrypted'), {
        module: 'audit_logs',
        code: 'audit_logs.history_decryption_failed',
      })
      return { ...entry, changesJson: null, snapshotBefore: null, snapshotAfter: null }
    }
  }

  async findByOperationId(
    operationId: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<ActionLog | null> {
    const trimmed = typeof operationId === 'string' ? operationId.trim() : ''
    if (!trimmed) return null
    const db = this.em.getKysely<any>()
    let query = db
      .selectFrom('action_logs')
      .select(['id'])
      .where('deleted_at', 'is', null)
      .where(sql`jsonb_typeof(context_json)`, '=', 'object')
      .where(sql`context_json->>'operationId'`, '=', trimmed)
    if (scope?.tenantId) query = query.where('tenant_id', '=', scope.tenantId)
    if (scope?.organizationId) query = query.where('organization_id', '=', scope.organizationId)
    const row = await query.orderBy('created_at', 'desc').limit(1).executeTakeFirst()
    if (row?.id) {
      const entry = await this.em.fork().findOne(ActionLog, { id: String(row.id), deletedAt: null })
      if (!entry) return null
      return this.decryptDetachedEntry(entry)
    }

    // Encrypted-at-rest fallback: when tenant encryption wraps `context_json` as a ciphertext
    // JSONB string, SQL `->>'operationId'` cannot inspect it directly. Scan recent scoped
    // entries in bounded batches and match against the decrypted `contextJson.operationId`.
    const batchSize = 100
    const maxScan = 500
    const where: Record<string, unknown> = { deletedAt: null }
    if (scope?.tenantId) where.tenantId = scope.tenantId
    if (scope?.organizationId) where.organizationId = scope.organizationId
    for (let offset = 0; offset < maxScan; offset += batchSize) {
      const candidates = await this.em.fork().find(ActionLog, where as FilterQuery<ActionLog>, {
        orderBy: { createdAt: 'DESC' },
        limit: batchSize,
        offset,
      })
      if (!candidates.length) break
      for (const candidate of candidates) {
        const decrypted = await this.decryptDetachedEntry(candidate)
        const ctx = decrypted.contextJson
        if (ctx && typeof ctx === 'object' && (ctx as Record<string, unknown>).operationId === trimmed) {
          return decrypted
        }
      }
      if (candidates.length < batchSize) break
    }
    return null
  }

  async latestUndoableForResource(params: {
    actorUserId: string
    tenantId?: string | null
    organizationId?: string | null
    resourceKind?: string | null
    resourceId?: string | null
  }) {
    const where: Record<string, unknown> = {
      undoToken: { $ne: null },
      executionState: { $in: ['done', 'undoing'] },
      strippedAt: null,
      deletedAt: null,
    }
    if (params.tenantId) where.tenantId = params.tenantId
    if (params.organizationId) where.organizationId = params.organizationId
    if (params.resourceKind) where.resourceKind = params.resourceKind
    if (params.resourceId) where.resourceId = params.resourceId

    return this.findLatestReplayEntry(params.actorUserId, where, 'createdAt')
  }

  async latestUndoneForActor(actorUserId: string, scope: { tenantId?: string | null; organizationId?: string | null }) {
    const where: Record<string, unknown> = {
      executionState: { $in: ['undone', 'redoing'] },
      strippedAt: null,
      deletedAt: null,
    }
    if (scope.tenantId) where.tenantId = scope.tenantId
    if (scope.organizationId) where.organizationId = scope.organizationId

    const latest = await this.findLatestReplayEntry(actorUserId, where, 'updatedAt')
    if (latest?.executionState === 'redoing' && typeof this.em.nativeUpdate === 'function') {
      const recovery = await this.recoverStrandedRedoClaim(latest.id, {
        tenantId: scope.tenantId ?? latest.tenantId ?? null,
        organizationId: scope.organizationId ?? latest.organizationId ?? null,
      })
      if (recovery === 'completed') {
        return this.findLatestReplayEntry(actorUserId, where, 'updatedAt')
      }
    }
    return latest
  }

  async markRedone(id: string) {
    const operationEm = this.em.fork()
    const log = await operationEm.findOne(ActionLog, { id, deletedAt: null })
    if (!log) return null

    log.executionState = 'redone'
    log.undoToken = null
    await operationEm.flush()
    return log
  }

  /**
   * Compare-and-set the source of a redo from `undone` to its final `redone`
   * state. When supplied, `transactionalEm` is the same EntityManager used by
   * the replayed command and its new action log, so a later failure restores
   * the source row to `undone` automatically.
   */
  async claimForRedo(id: string, transactionalEm?: EntityManager): Promise<boolean> {
    const operationEm = transactionalEm ?? this.em
    const affected = await operationEm.nativeUpdate(
      ActionLog,
      { id, executionState: 'undone', strippedAt: null, deletedAt: null },
      { executionState: 'redone', undoToken: null },
    )
    return affected === 1
  }

  /**
   * Begins a non-atomic redo by moving the source log into the transient `redoing`
   * state so older undone history stays blocked until the replayed command settles.
   * Settlement forks the request EntityManager outside a transaction so dirty or
   * failed command state on the request EntityManager cannot block claim finalization.
   */
  async beginRedoReplay(id: string, transactionalEm?: EntityManager) {
    const operationEm = transactionalEm ?? this.em
    const claimedAt = new Date()
    const affected = await operationEm.nativeUpdate(
      ActionLog,
      { id, executionState: 'undone', strippedAt: null, deletedAt: null },
      { executionState: 'redoing', undoToken: null, updatedAt: claimedAt },
    )
    if (affected !== 1) return null

    const settle = async (executionState: 'redone' | 'undone') => {
      // Fork outside an active transaction so failed or dirty request EntityManager
      // state cannot prevent the claim from settling cleanly.
      const settlementEm = transactionalEm ?? (this.em.isInTransaction() ? this.em : this.em.fork())
      const updated = await settlementEm.nativeUpdate(
        ActionLog,
        { id, executionState: 'redoing', updatedAt: claimedAt, deletedAt: null },
        { executionState, updatedAt: new Date() },
      )
      if (updated === 1) return true
      return executionState === 'redone' && (await settlementEm.count(ActionLog, {
        id, executionState: 'redone', deletedAt: null,
      })) === 1
    }
    return {
      complete: () => settle('redone'),
      release: () => settle('undone'),
    }
  }

  /**
   * Finalizes a stranded `redoing` claim to `redone` after a committed redo
   * (used by operation recovery when the original settlement write failed).
   */
  async completeRedoReplay(id: string, transactionalEm?: EntityManager): Promise<boolean> {
    // Fork outside an active transaction to keep settlement isolated from request EM state.
    const settlementEm = transactionalEm ?? (this.em.isInTransaction() ? this.em : this.em.fork())
    const updated = await settlementEm.nativeUpdate(
      ActionLog,
      { id, executionState: 'redoing', deletedAt: null },
      { executionState: 'redone', updatedAt: new Date() },
    )
    return updated === 1
  }

  /**
   * Finalizes an in-flight claim only when a committed redo successor proves the outcome.
   * A missing successor can also mean a slow command or an interrupted log write.
   */
  async recoverStrandedRedoClaim(
    id: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<'completed' | 'active' | 'not_stranded'> {
    // Use a clean EntityManager so recovery sees the stored claim and any committed successor.
    const lookupEm = this.em.isInTransaction() ? this.em : this.em.fork()
    const entry = await lookupEm.findOne(ActionLog, { id, ...scope, executionState: 'redoing', deletedAt: null })
    if (!entry) return 'not_stranded'
    if (!(await this.hasCommittedRedoSuccessor(lookupEm, entry))) return 'active'

    const settled = await lookupEm.nativeUpdate(
      ActionLog,
      { id, ...scope, executionState: 'redoing', updatedAt: entry.updatedAt, deletedAt: null },
      { executionState: 'redone', updatedAt: new Date() },
    )
    return settled === 1 ? 'completed' : 'not_stranded'
  }

  private async hasCommittedRedoSuccessor(lookupEm: EntityManager, source: ActionLog): Promise<boolean> {
    const where = {
      id: { $ne: source.id },
      tenantId: source.tenantId,
      organizationId: source.organizationId,
      commandId: source.commandId,
      createdAt: { $gte: source.updatedAt },
      deletedAt: null,
    }
    const plaintextSuccessor = await lookupEm.findOne(ActionLog, {
      ...where,
      [raw(`"context_json" ->> 'historyAction'`)]: 'redo',
      [raw(`"context_json" ->> 'sourceLogId'`)]: source.id,
    }, { fields: ['id'] })
    if (plaintextSuccessor) return true
    if (!isEncryptedReadEnabled(this.tenantEncryptionService)) return false

    const batchSize = 100
    const maxScan = 500
    for (let offset = 0; offset < maxScan; offset += batchSize) {
      const candidates = await lookupEm.find(ActionLog, where, {
        orderBy: { createdAt: 'DESC', id: 'DESC' },
        limit: batchSize,
        offset,
      })
      for (const candidate of candidates) {
        const { contextJson } = await this.decryptDetachedEntry(candidate)
        if (contextJson?.historyAction === 'redo' && contextJson.sourceLogId === source.id) return true
      }
      if (candidates.length < batchSize) break
    }
    return false
  }

  /**
   * Reverts a non-transactional `claimForRedo` after the replayed command failed,
   * so the source log stays redoable. Uses `transactionalEm` or an open request
   * transaction when the claim ran inside one; otherwise a fork, so a failed
   * command's request EntityManager state cannot block the compensation.
   */
  async releaseRedoClaim(id: string, transactionalEm?: EntityManager): Promise<boolean> {
    const operationEm = transactionalEm ?? (this.em.isInTransaction() ? this.em : this.em.fork())
    const affected = await operationEm.nativeUpdate(
      ActionLog,
      { id, executionState: 'redone', deletedAt: null },
      { executionState: 'undone' },
    )
    return affected === 1
  }

  async backfillProjections(options: ActionLogProjectionBackfillOptions = {}): Promise<ActionLogProjectionBackfillResult> {
    const batchSize = Math.min(Math.max(Math.trunc(options.batchSize ?? 250), 1), 1000)
    const logger = options.logger ?? (() => {})
    const result: ActionLogProjectionBackfillResult = {
      errors: 0,
      scanned: 0,
      skipped: 0,
      updated: 0,
    }

    let cursorCreatedAt: Date | null = null
    let cursorId: string | null = null
    const reportedCodes = new Set<string>()

    while (true) {
      let rowsQuery = (this.em.getKysely<any>() as any)
        .selectFrom('action_logs')
        .select([
          'action_logs.id',
          'action_logs.tenant_id',
          'action_logs.organization_id',
          'action_logs.actor_user_id',
          'action_logs.command_id',
          'action_logs.action_label',
          'action_logs.snapshot_before',
          'action_logs.changes_json',
          'action_logs.context_json',
          'action_logs.action_type',
          'action_logs.source_key',
          'action_logs.changed_fields',
          'action_logs.primary_changed_field',
          'action_logs.correlation_keys',
          'action_logs.created_at',
        ])
        .where('action_logs.deleted_at', 'is', null) as any

      if (options.tenantId) rowsQuery = rowsQuery.where('action_logs.tenant_id', '=', options.tenantId)
      if (options.organizationId) rowsQuery = rowsQuery.where('action_logs.organization_id', '=', options.organizationId)

      if (!options.force) {
        rowsQuery = rowsQuery.where((eb: any) =>
          eb.or([
            eb('action_logs.action_type', 'is', null),
            eb('action_logs.source_key', 'is', null),
            eb('action_logs.changed_fields', 'is', null),
            eb('action_logs.correlation_keys', 'is', null),
          ])
        )
      }

      if (cursorCreatedAt && cursorId) {
        rowsQuery = rowsQuery.where((eb: any) =>
          eb.or([
            eb('action_logs.created_at', '>', cursorCreatedAt),
            eb.and([
              eb('action_logs.created_at', '=', cursorCreatedAt),
              eb('action_logs.id', '>', cursorId),
            ]),
          ])
        )
      }

      const rows: BackfillRow[] = await rowsQuery
        .orderBy('action_logs.created_at', 'asc')
        .orderBy('action_logs.id', 'asc')
        .limit(batchSize)
        .execute()

      if (rows.length === 0) break

      for (const row of rows) {
        result.scanned += 1

        try {
          const decrypted = await this.decryptEntryPayload(row as unknown as Record<string, unknown>)
          const projection = deriveActionLogProjection({
            actorUserId: readString(decrypted, 'actorUserId', 'actor_user_id'),
            actionLabel: readString(decrypted, 'actionLabel', 'action_label'),
            changes: readRecord(decrypted, 'changesJson', 'changes_json'),
            commandId: readString(decrypted, 'commandId', 'command_id') ?? 'unknown',
            context: readRecord(decrypted, 'contextJson', 'context_json'),
            snapshotBefore: readValue(decrypted, 'snapshotBefore', 'snapshot_before'),
          })

          const needsUpdate = options.force === true
            || row.action_type !== projection.actionType
            || row.source_key !== projection.sourceKey
            || row.primary_changed_field !== projection.primaryChangedField
            || !stringArraysEqual(row.changed_fields, projection.changedFields)
            || !stringArraysEqual(row.correlation_keys, projection.correlationKeys)

          if (!needsUpdate) {
            result.skipped += 1
            continue
          }

          await (this.em.getKysely<any>() as any)
            .updateTable('action_logs')
            .set({
              action_type: projection.actionType,
              changed_fields: projection.changedFields,
              primary_changed_field: projection.primaryChangedField,
              correlation_keys: projection.correlationKeys,
              source_key: projection.sourceKey,
            })
            .where('id', '=', row.id)
            .execute()

          result.updated += 1
        } catch (err) {
          result.errors += 1
          logger(`[backfill] Failed for action log ${row.id}: ${err instanceof Error ? err.message : String(err)}`)
          const code = isEncryptionUnavailableError(err)
            ? 'audit_logs.projection_backfill_encryption_unavailable'
            : 'audit_logs.projection_backfill_failed'
          if (!reportedCodes.has(code)) {
            reportedCodes.add(code)
            reportTelemetryError(err, { module: 'audit_logs', code })
          }
        }
      }

      const lastRow = rows[rows.length - 1]
      cursorCreatedAt = lastRow.created_at
      cursorId = lastRow.id

      logger(
        `[backfill] Processed ${result.scanned} action logs (updated: ${result.updated}, skipped: ${result.skipped}, errors: ${result.errors})`,
      )

      if (rows.length < batchSize) break
    }

    return result
  }

  private partitionStripRefs(
    scope: PrivacyScope,
    refs: readonly PrivacyRecordRef[],
  ): Array<{
    key: string
    mode: 'any' | 'null' | 'org' | 'org-or-null'
    organizationId: string | null
    recordIds: string[]
    refsById: Map<string, PrivacyRecordRef>
  }> {
    const groups = new Map<
      string,
      {
        key: string
        mode: 'any' | 'null' | 'org' | 'org-or-null'
        organizationId: string | null
        recordIds: Set<string>
        refsById: Map<string, PrivacyRecordRef>
      }
    >()

    for (const ref of refs) {
      const recordId = typeof ref.recordId === 'string' ? ref.recordId.trim() : ''
      if (!recordId) continue

      let mode: 'any' | 'null' | 'org' | 'org-or-null'
      let orgId: string | null = null

      if (scope.organizationId) {
        if (ref.organizationId === undefined) {
          mode = 'org-or-null'
          orgId = scope.organizationId
        } else if (ref.organizationId === null) {
          mode = 'null'
          orgId = null
        } else if (ref.organizationId === scope.organizationId) {
          mode = 'org'
          orgId = scope.organizationId
        } else {
          // Cross-organization ref outside authorized scope — skip fail-closed.
          continue
        }
      } else if (ref.organizationId === undefined) {
        mode = 'any'
        orgId = null
      } else if (ref.organizationId === null) {
        mode = 'null'
        orgId = null
      } else {
        mode = 'org'
        orgId = ref.organizationId
      }

      const key = `${mode}:${orgId ?? 'null'}`
      let group = groups.get(key)
      if (!group) {
        group = { key, mode, organizationId: orgId, recordIds: new Set(), refsById: new Map() }
        groups.set(key, group)
      }
      group.recordIds.add(recordId)
      if (!group.refsById.has(recordId)) {
        group.refsById.set(recordId, ref)
      }
    }

    return Array.from(groups.values()).map((g) => ({
      key: g.key,
      mode: g.mode,
      organizationId: g.organizationId,
      recordIds: Array.from(g.recordIds),
      refsById: g.refsById,
    }))
  }

  private applyStripFilter<Row>(
    baseQuery: SelectQueryBuilder<PrivacyActionLogDatabase, 'action_logs', Row>,
    tenantId: string,
    partition: { mode: 'any' | 'null' | 'org' | 'org-or-null'; organizationId: string | null },
    idChunk: readonly string[],
  ): SelectQueryBuilder<PrivacyActionLogDatabase, 'action_logs', Row> {
    let query = baseQuery
      .where('action_logs.tenant_id', '=', tenantId)
      .where((eb) =>
        eb.or([
          eb('action_logs.resource_id', 'in', idChunk),
          eb('action_logs.parent_resource_id', 'in', idChunk),
          eb('action_logs.related_resource_id', 'in', idChunk),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb('action_logs.command_payload', 'is not', null),
          eb('action_logs.snapshot_before', 'is not', null),
          eb('action_logs.snapshot_after', 'is not', null),
          eb('action_logs.changes_json', 'is not', null),
          eb('action_logs.context_json', 'is not', null),
          eb('action_logs.undo_token', 'is not', null),
        ]),
      )

    const { organizationId } = partition
    if (partition.mode === 'null') {
      query = query.where('action_logs.organization_id', 'is', null)
    } else if (partition.mode === 'org' && organizationId) {
      query = query.where('action_logs.organization_id', '=', organizationId)
    } else if (partition.mode === 'org-or-null' && organizationId) {
      query = query.where((eb) =>
        eb.or([
          eb('action_logs.organization_id', '=', organizationId),
          eb('action_logs.organization_id', 'is', null),
        ]),
      )
    }

    return query
  }

  async countStrippableForResources(
    scope: PrivacyScope,
    refs: readonly PrivacyRecordRef[],
  ): Promise<number> {
    if (!scope.tenantId || refs.length === 0) return 0
    const partitions = this.partitionStripRefs(scope, refs)
    if (partitions.length === 0) return 0

    const db = this.em.getKysely<PrivacyActionLogDatabase>()
    let total = 0
    const REF_CHUNK_SIZE = 500

    for (const partition of partitions) {
      for (let offset = 0; offset < partition.recordIds.length; offset += REF_CHUNK_SIZE) {
        const idChunk = partition.recordIds.slice(offset, offset + REF_CHUNK_SIZE)
        const row = await this.applyStripFilter(
          db.selectFrom('action_logs').select(sql<string>`count(*)`.as('count')),
          scope.tenantId,
          partition,
          idChunk,
        ).executeTakeFirst()
        const rawCount = row?.count ?? 0
        total += typeof rawCount === 'number' ? rawCount : Number.parseInt(String(rawCount), 10) || 0
      }
    }

    return total
  }

  async stripForResources(
    scope: PrivacyScope,
    refs: readonly PrivacyRecordRef[],
  ): Promise<{ stripped: number; pending: number; pendingRefs: PrivacyRecordRef[] }> {
    if (!scope.tenantId || refs.length === 0) {
      return { stripped: 0, pending: 0, pendingRefs: [] }
    }
    const partitions = this.partitionStripRefs(scope, refs)
    if (partitions.length === 0) {
      return { stripped: 0, pending: 0, pendingRefs: [] }
    }

    const db = this.em.getKysely<PrivacyActionLogDatabase>()
    const REF_CHUNK_SIZE = 500
    const ROW_BATCH_SIZE = 1000
    let stripped = 0
    let pending = 0
    const pendingRefMap = new Map<string, PrivacyRecordRef>()
    const now = new Date()

    for (const partition of partitions) {
      for (let offset = 0; offset < partition.recordIds.length; offset += REF_CHUNK_SIZE) {
        const idChunk = partition.recordIds.slice(offset, offset + REF_CHUNK_SIZE)
        const pendingRowIds = new Set<string>()

        for (;;) {
          let selectQuery = this.applyStripFilter(
            db
              .selectFrom('action_logs')
              .select([
                'action_logs.id',
                'action_logs.execution_state',
                'action_logs.resource_id',
                'action_logs.parent_resource_id',
                'action_logs.related_resource_id',
              ]),
            scope.tenantId,
            partition,
            idChunk,
          )
          if (pendingRowIds.size > 0) {
            selectQuery = selectQuery.where('action_logs.id', 'not in', Array.from(pendingRowIds))
          }
          const rows = await selectQuery.orderBy('action_logs.id', 'asc').limit(ROW_BATCH_SIZE).execute()

          if (rows.length === 0) break

          const readyIds: string[] = []
          for (const row of rows) {
            if (row.execution_state === 'undoing' || row.execution_state === 'redoing') {
              pendingRowIds.add(row.id)
              pending += 1
              for (const candidateId of [row.resource_id, row.parent_resource_id, row.related_resource_id]) {
                const matchedRef = candidateId ? partition.refsById.get(candidateId) : undefined
                if (matchedRef) {
                  pendingRefMap.set(
                    `${matchedRef.entityType}\0${matchedRef.recordId}\0${matchedRef.organizationId ?? ''}`,
                    matchedRef,
                  )
                }
              }
            } else {
              readyIds.push(row.id)
            }
          }

          if (readyIds.length === 0) continue

          const updated = await db
            .updateTable('action_logs')
            .set({
              command_payload: null,
              snapshot_before: null,
              snapshot_after: null,
              changes_json: null,
              context_json: null,
              undo_token: null,
              stripped_at: sql<Date>`coalesce(stripped_at, ${now})`,
            })
            .where('id', 'in', readyIds)
            .where('tenant_id', '=', scope.tenantId)
            .where('execution_state', 'not in', ['undoing', 'redoing'])
            .returning('id')
            .execute()

          stripped += updated.length
        }
      }
    }

    return { stripped, pending, pendingRefs: Array.from(pendingRefMap.values()) }
  }

  async pruneExpiredActionLogs(
    scope: PrivacyScope,
    olderThan: Date,
    opts: ActionLogPruneOptions,
  ): Promise<ActionLogPruneResult> {
    if (
      !scope.tenantId
      || !(olderThan instanceof Date)
      || Number.isNaN(olderThan.getTime())
      || !Number.isFinite(opts.limit)
      || opts.limit <= 0
    ) {
      return { deleted: 0, anonymized: 0, done: true }
    }

    type PruneCandidateRow = {
      id: string
      tenant_id?: string | null
      organization_id?: string | null
      command_id: string | null
      resource_kind?: string | null
      created_at?: Date | string | null
      created_at_text?: string | null
    }

    const db = this.em.getKysely<PrivacyActionLogDatabase>()
    const batchLimit = Math.min(Math.max(Math.trunc(opts.limit), 1), PRUNE_SCAN_PAGE_MAX)
    const scanPageSize = Math.min(Math.max(batchLimit + 1, PRUNE_SCAN_PAGE_MIN), PRUNE_SCAN_PAGE_MAX)
    const maxScanPages = typeof opts.maxScanPages === 'number' && Number.isFinite(opts.maxScanPages) && opts.maxScanPages > 0
      ? Math.trunc(opts.maxScanPages)
      : null
    const deadlineMs = typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs)
      ? opts.deadlineMs
      : undefined
    const clock = opts.clock ?? Date.now
    const includeCursor = opts.cursor !== undefined || maxScanPages !== null || deadlineMs !== undefined

    let readDeks: readonly TenantDek[] | null = null
    let classificationErrorLogged = false
    let unreadableWarningLogged = false

    const loadReadDeks = async (): Promise<readonly TenantDek[]> => {
      if (readDeks !== null) return readDeks
      if (!this.tenantEncryptionService || !isEncryptedReadEnabled(this.tenantEncryptionService)) {
        readDeks = []
        return readDeks
      }
      if (!canResolveServiceReadDeks(this.tenantEncryptionService)) {
        readDeks = []
        return readDeks
      }
      readDeks = await resolveServiceReadDeks(this.tenantEncryptionService, scope.tenantId)
      return readDeks
    }

    const decryptClassificationField = async (
      row: PruneCandidateRow,
      field: 'command_id' | 'resource_kind',
      rawValue: string,
    ): Promise<string | null> => {
      if (!isEncryptedReadEnabled(this.tenantEncryptionService)) {
        if (!unreadableWarningLogged) {
          unreadableWarningLogged = true
          logger.warn('Retaining encrypted action log row because tenant encryption reads are unavailable', {
            tenantId: scope.tenantId,
          })
        }
        return null
      }

      const deks = await loadReadDeks()
      const fieldAad = buildEncryptionAad({
        keyId: row.tenant_id ?? scope.tenantId,
        entityId: 'audit_logs:action_log',
        field,
      })
      for (const dek of deks) {
        const decrypted = decryptWithAesGcm(rawValue, dek.key, { requireValidUtf8: true, aad: fieldAad })
        if (decrypted !== null) return decrypted
      }

      if (deks.length === 0 && typeof this.tenantEncryptionService.decryptEntityPayload === 'function') {
        const camelField = field === 'command_id' ? 'commandId' : 'resourceKind'
        const decryptedPayload = await this.tenantEncryptionService.decryptEntityPayload(
          'audit_logs:action_log',
          {
            tenantId: row.tenant_id ?? scope.tenantId,
            organizationId: row.organization_id ?? null,
            [field]: rawValue,
            [camelField]: rawValue,
          },
          row.tenant_id ?? scope.tenantId,
          row.organization_id ?? null,
          { em: this.em },
        )
        const candidate = readString(decryptedPayload, camelField, field)
        if (candidate && candidate !== rawValue && !isEncryptedActionLogEnvelope(candidate)) {
          return candidate
        }
        return null
      }

      if (typeof this.tenantEncryptionService.assertSealedReadAllowed === 'function') {
        this.tenantEncryptionService.assertSealedReadAllowed(scope.tenantId)
      }
      return null
    }

    const classifyRow = async (row: PruneCandidateRow): Promise<ActionLogPruneClassification> => {
      if (row.tenant_id !== undefined && row.tenant_id !== scope.tenantId) {
        return 'protected'
      }

      const rawResourceKind = typeof row.resource_kind === 'string' ? row.resource_kind.trim() : null
      if (rawResourceKind) {
        if (isProtectedActionLogResourceKind(rawResourceKind)) {
          return 'protected'
        }
        if (isEncryptedActionLogEnvelope(rawResourceKind)) {
          try {
            const decryptedKind = await decryptClassificationField(row, 'resource_kind', rawResourceKind)
            if (!decryptedKind || decryptedKind.trim().length === 0 || isEncryptedActionLogEnvelope(decryptedKind)) {
              return 'unreadable'
            }
            if (isProtectedActionLogResourceKind(decryptedKind)) {
              return 'protected'
            }
          } catch (err) {
            if (isEncryptionUnavailableError(err)) throw err
            if (!classificationErrorLogged) {
              classificationErrorLogged = true
              logger.warn('Failed to classify encrypted action log resource kind during retention pruning; retaining row', {
                tenantId: scope.tenantId,
                err,
              })
              reportTelemetryError(err, {
                module: 'audit_logs',
                code: 'audit_logs.prune_classification_failed',
              })
            }
            return 'unreadable'
          }
        }
      }

      if (typeof row.command_id !== 'string' || row.command_id.trim().length === 0) {
        return 'unreadable'
      }

      const rawCommandId = row.command_id.trim()
      if (!isEncryptedActionLogEnvelope(rawCommandId)) {
        return isProtectedActionLogCommandId(rawCommandId) ? 'protected' : 'prunable'
      }

      try {
        const decryptedCommandId = await decryptClassificationField(row, 'command_id', rawCommandId)
        if (
          !decryptedCommandId
          || decryptedCommandId.trim().length === 0
          || isEncryptedActionLogEnvelope(decryptedCommandId)
        ) {
          return 'unreadable'
        }
        return isProtectedActionLogCommandId(decryptedCommandId) ? 'protected' : 'prunable'
      } catch (err) {
        if (isEncryptionUnavailableError(err)) throw err
        if (!classificationErrorLogged) {
          classificationErrorLogged = true
          logger.warn('Failed to classify encrypted action log command during retention pruning; retaining row', {
            tenantId: scope.tenantId,
            err,
          })
          reportTelemetryError(err, {
            module: 'audit_logs',
            code: 'audit_logs.prune_classification_failed',
          })
        }
        return 'unreadable'
      }
    }

    const prunableIds: string[] = []
    const prunableIdSet = new Set<string>()
    let cursor: ActionLogPruneScanCursor | null = normalizeActionLogPruneCursor(opts.cursor)
    let lastProcessedCursor: ActionLogPruneScanCursor | null = cursor
    let hasMore = false
    let pagesScanned = 0

    for (;;) {
      let query = db
        .selectFrom('action_logs')
        .select([
          'action_logs.id',
          'action_logs.tenant_id',
          'action_logs.organization_id',
          'action_logs.command_id',
          'action_logs.resource_kind',
          'action_logs.created_at',
          sql<string>`action_logs.created_at::text`.as('created_at_text'),
        ])
        .where('action_logs.tenant_id', '=', scope.tenantId)
        .where('action_logs.created_at', '<', olderThan)
        .where('action_logs.execution_state', 'not in', ['undoing', 'redoing'])
        .where(sql<boolean>`action_logs.command_id not like 'privacy.%' escape '\\'`)
        .where(sql<boolean>`action_logs.command_id not like 'data\\_exit.subject.%' escape '\\'`)
        .where(sql<boolean>`action_logs.command_id not like 'data\\_exit.subject\\_erasure.%' escape '\\'`)
        .where(sql<boolean>`(
          action_logs.resource_kind is null
          or (
            action_logs.resource_kind not like 'privacy.%' escape '\\'
            and action_logs.resource_kind != 'data_exit.subject_export'
            and action_logs.resource_kind != 'data_exit.subject_erasure'
            and action_logs.resource_kind not like 'data\\_exit.subject.%' escape '\\'
            and action_logs.resource_kind not like 'data\\_exit.subject\\_export.%' escape '\\'
            and action_logs.resource_kind not like 'data\\_exit.subject\\_erasure.%' escape '\\'
          )
        )`)

      if (scope.organizationId) {
        query = query.where('action_logs.organization_id', '=', scope.organizationId)
      }

      if (cursor) {
        const activeCursor = cursor
        if (activeCursor.createdAtText) {
          const cursorTs = sql<Date>`${activeCursor.createdAtText}::timestamptz`
          query = query.where((eb) =>
            eb.or([
              eb('action_logs.created_at', '>', cursorTs),
              eb.and([
                eb('action_logs.created_at', '=', cursorTs),
                eb('action_logs.id', '>', activeCursor.id),
              ]),
            ]),
          )
        } else if (activeCursor.createdAt) {
          const cursorDate = new Date(activeCursor.createdAt)
          query = query.where((eb) =>
            eb.or([
              eb('action_logs.created_at', '>', cursorDate),
              eb.and([
                eb('action_logs.created_at', '=', cursorDate),
                eb('action_logs.id', '>', activeCursor.id),
              ]),
            ]),
          )
        } else {
          query = query.where('action_logs.id', '>', activeCursor.id)
        }
      }

      const rows: PruneCandidateRow[] = await query
        .orderBy('action_logs.created_at', 'asc')
        .orderBy('action_logs.id', 'asc')
        .limit(scanPageSize)
        .execute()

      pagesScanned += 1
      if (rows.length === 0) break

      const pageSeenIds = new Set<string>()
      for (const row of rows) {
        if (pageSeenIds.has(row.id) || prunableIdSet.has(row.id)) continue
        pageSeenIds.add(row.id)
        const classification = await classifyRow(row)
        if (classification === 'prunable') {
          if (prunableIds.length >= batchLimit) {
            hasMore = true
            break
          }
          prunableIds.push(row.id)
          prunableIdSet.add(row.id)
        }
        lastProcessedCursor = actionLogPruneCursorFromRow(row)
      }

      if (hasMore || rows.length < scanPageSize) break

      const nextCursor = actionLogPruneCursorFromRow(rows[rows.length - 1])
      if (cursor && actionLogPruneCursorsEqual(cursor, nextCursor)) {
        break
      }
      cursor = nextCursor
      lastProcessedCursor = nextCursor

      if (
        (maxScanPages !== null && pagesScanned >= maxScanPages)
        || (deadlineMs !== undefined && clock() >= deadlineMs)
      ) {
        hasMore = true
        break
      }
    }

    const done = !hasMore
    const targetIds = prunableIds.slice(0, batchLimit)
    const cursorPatch = includeCursor && !done && lastProcessedCursor
      ? { nextCursor: lastProcessedCursor }
      : {}

    if (opts.dryRun || targetIds.length === 0) {
      return { deleted: targetIds.length, anonymized: 0, done, ...cursorPatch }
    }

    let deleteQuery = db
      .deleteFrom('action_logs')
      .where('id', 'in', targetIds)
      .where('tenant_id', '=', scope.tenantId)
      .where('execution_state', 'not in', ['undoing', 'redoing'])

    if (scope.organizationId) {
      deleteQuery = deleteQuery.where('organization_id', '=', scope.organizationId)
    }

    const deleteResult = await deleteQuery.executeTakeFirst()
    const numDeleted = Number(deleteResult?.numDeletedRows ?? targetIds.length)
    return {
      deleted: Number.isFinite(numDeleted) ? numDeleted : targetIds.length,
      anonymized: 0,
      done,
      ...cursorPatch,
    }
  }

  /**
   * Prunes expired platform/system action logs with `tenant_id IS NULL`.
   *
   * Mirrors `pruneExpiredActionLogs`'s DSR/privacy evidence and undo/redo guards,
   * while failing closed on any encrypted `command_id` / `resource_kind` envelope
   * (platform rows have no tenant DEK). Bounds page scanning by `maxScanPages`
   * (default `DEFAULT_PRUNE_MAX_SCAN_PAGES`) and optional `deadlineMs` so a prefix
   * of unreadable/protected rows never overruns the worker budget or grows memory
   * unboundedly; when paused, returns `done: false` with a resumable `nextCursor`.
   */
  async pruneExpiredTenantlessActionLogs(
    olderThan: Date,
    opts: ActionLogPruneOptions,
  ): Promise<ActionLogPruneResult> {
    if (
      !(olderThan instanceof Date)
      || Number.isNaN(olderThan.getTime())
      || !Number.isFinite(opts.limit)
      || opts.limit <= 0
    ) {
      return { deleted: 0, anonymized: 0, done: true }
    }

    type PruneCandidateRow = {
      id: string
      tenant_id?: string | null
      command_id: string | null
      resource_kind?: string | null
      created_at?: Date | string | null
      created_at_text?: string | null
    }

    const db = this.em.getKysely<PrivacyActionLogDatabase>()
    const batchLimit = Math.min(Math.max(Math.trunc(opts.limit), 1), PRUNE_SCAN_PAGE_MAX)
    const scanPageSize = Math.min(Math.max(batchLimit + 1, PRUNE_SCAN_PAGE_MIN), PRUNE_SCAN_PAGE_MAX)
    const maxScanPages = typeof opts.maxScanPages === 'number' && Number.isFinite(opts.maxScanPages) && opts.maxScanPages > 0
      ? Math.trunc(opts.maxScanPages)
      : DEFAULT_PRUNE_MAX_SCAN_PAGES
    const deadlineMs = typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs)
      ? opts.deadlineMs
      : undefined
    const clock = opts.clock ?? Date.now

    const classifyRow = (row: PruneCandidateRow): ActionLogPruneClassification => {
      if (row.tenant_id !== undefined && row.tenant_id !== null) {
        return 'protected'
      }

      const rawResourceKind = typeof row.resource_kind === 'string' ? row.resource_kind.trim() : null
      if (rawResourceKind) {
        if (isProtectedActionLogResourceKind(rawResourceKind)) {
          return 'protected'
        }
        if (isEncryptedActionLogEnvelope(rawResourceKind)) {
          return 'unreadable'
        }
      }

      if (typeof row.command_id !== 'string' || row.command_id.trim().length === 0) {
        return 'unreadable'
      }

      const rawCommandId = row.command_id.trim()
      if (isEncryptedActionLogEnvelope(rawCommandId)) {
        return 'unreadable'
      }

      return isProtectedActionLogCommandId(rawCommandId) ? 'protected' : 'prunable'
    }

    const prunableIds: string[] = []
    const prunableIdSet = new Set<string>()
    let cursor: ActionLogPruneScanCursor | null = normalizeActionLogPruneCursor(opts.cursor)
    let lastProcessedCursor: ActionLogPruneScanCursor | null = cursor
    let hasMore = false
    let pagesScanned = 0

    for (;;) {
      let query = db
        .selectFrom('action_logs')
        .select([
          'action_logs.id',
          'action_logs.tenant_id',
          'action_logs.command_id',
          'action_logs.resource_kind',
          'action_logs.created_at',
          sql<string>`action_logs.created_at::text`.as('created_at_text'),
        ])
        .where('action_logs.tenant_id', 'is', null)
        .where('action_logs.created_at', '<', olderThan)
        .where('action_logs.execution_state', 'not in', ['undoing', 'redoing'])
        .where(sql<boolean>`action_logs.command_id not like 'privacy.%' escape '\\'`)
        .where(sql<boolean>`action_logs.command_id not like 'data\\_exit.subject.%' escape '\\'`)
        .where(sql<boolean>`action_logs.command_id not like 'data\\_exit.subject\\_erasure.%' escape '\\'`)
        .where(sql<boolean>`(
          action_logs.resource_kind is null
          or (
            action_logs.resource_kind not like 'privacy.%' escape '\\'
            and action_logs.resource_kind != 'data_exit.subject_export'
            and action_logs.resource_kind != 'data_exit.subject_erasure'
            and action_logs.resource_kind not like 'data\\_exit.subject.%' escape '\\'
            and action_logs.resource_kind not like 'data\\_exit.subject\\_export.%' escape '\\'
            and action_logs.resource_kind not like 'data\\_exit.subject\\_erasure.%' escape '\\'
          )
        )`)

      if (cursor) {
        const activeCursor = cursor
        if (activeCursor.createdAtText) {
          const cursorTs = sql<Date>`${activeCursor.createdAtText}::timestamptz`
          query = query.where((eb) =>
            eb.or([
              eb('action_logs.created_at', '>', cursorTs),
              eb.and([
                eb('action_logs.created_at', '=', cursorTs),
                eb('action_logs.id', '>', activeCursor.id),
              ]),
            ]),
          )
        } else if (activeCursor.createdAt) {
          const cursorDate = new Date(activeCursor.createdAt)
          query = query.where((eb) =>
            eb.or([
              eb('action_logs.created_at', '>', cursorDate),
              eb.and([
                eb('action_logs.created_at', '=', cursorDate),
                eb('action_logs.id', '>', activeCursor.id),
              ]),
            ]),
          )
        } else {
          query = query.where('action_logs.id', '>', activeCursor.id)
        }
      }

      const rows: PruneCandidateRow[] = await query
        .orderBy('action_logs.created_at', 'asc')
        .orderBy('action_logs.id', 'asc')
        .limit(scanPageSize)
        .execute()

      pagesScanned += 1
      if (rows.length === 0) break

      const pageSeenIds = new Set<string>()
      for (const row of rows) {
        if (pageSeenIds.has(row.id) || prunableIdSet.has(row.id)) continue
        pageSeenIds.add(row.id)
        if (classifyRow(row) === 'prunable') {
          if (prunableIds.length >= batchLimit) {
            hasMore = true
            break
          }
          prunableIds.push(row.id)
          prunableIdSet.add(row.id)
        }
        lastProcessedCursor = actionLogPruneCursorFromRow(row)
      }

      if (hasMore || rows.length < scanPageSize) break

      const nextCursor = actionLogPruneCursorFromRow(rows[rows.length - 1])
      if (cursor && actionLogPruneCursorsEqual(cursor, nextCursor)) {
        break
      }
      cursor = nextCursor
      lastProcessedCursor = nextCursor

      if (
        pagesScanned >= maxScanPages
        || (deadlineMs !== undefined && clock() >= deadlineMs)
      ) {
        hasMore = true
        break
      }
    }

    const done = !hasMore
    const targetIds = prunableIds.slice(0, batchLimit)
    const cursorPatch = !done && lastProcessedCursor
      ? { nextCursor: lastProcessedCursor }
      : {}

    if (opts.dryRun || targetIds.length === 0) {
      return { deleted: targetIds.length, anonymized: 0, done, ...cursorPatch }
    }

    const deleteResult = await db
      .deleteFrom('action_logs')
      .where('id', 'in', targetIds)
      .where('tenant_id', 'is', null)
      .where('execution_state', 'not in', ['undoing', 'redoing'])
      .executeTakeFirst()

    const numDeleted = Number(deleteResult?.numDeletedRows ?? targetIds.length)
    return {
      deleted: Number.isFinite(numDeleted) ? numDeleted : targetIds.length,
      anonymized: 0,
      done,
      ...cursorPatch,
    }
  }
}

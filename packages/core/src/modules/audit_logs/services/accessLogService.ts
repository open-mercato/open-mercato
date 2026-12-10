import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { AccessLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import {
  accessLogCreateSchema,
  accessLogListSchema,
  type AccessLogCreateInput,
  type AccessLogListQuery,
  type AccessLogScopedFilters,
} from '@open-mercato/core/modules/audit_logs/data/validators'
import {
  isNoneScope,
  normalizeReadScopeData,
  readScopeToMikroFilter,
  type ReadScope,
} from '@open-mercato/shared/lib/auth/readScope'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { E } from '#generated/entities.ids.generated'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getDefaultCoreAccessLogResourceKinds } from '@open-mercato/shared/lib/db/accessLogCoreKinds'
import {
  createBoundedPendingOperationTracker,
  parsePendingOperationCapacity,
  type BoundedPendingOperationTracker,
} from '@open-mercato/shared/lib/telemetry/pending'

const logger = createLogger('audit_logs').child({ component: 'access-log-service' })

const DEFAULT_CORE_RESOURCE_KINDS: readonly string[] = Object.freeze(['auth.user', 'auth.role'])
const VALID_RESOURCE_KIND_PATTERN = /^[A-Za-z0-9._:-]+$/

const ACCESS_LOG_RETENTION_LOG_KEY = Symbol.for('@open-mercato/core.accessLogRetentionLog')

type AccessLogRetentionLogStore = {
  configLogged: boolean
  warnedMalformedTokens: Set<string>
}

function accessLogRetentionLogStore(): AccessLogRetentionLogStore {
  const globalStore = globalThis as unknown as Record<symbol, AccessLogRetentionLogStore | undefined>
  globalStore[ACCESS_LOG_RETENTION_LOG_KEY] ??= {
    configLogged: false,
    warnedMalformedTokens: new Set<string>(),
  }
  return globalStore[ACCESS_LOG_RETENTION_LOG_KEY]
}

function warnMalformedExtraResourceKind(token: string): void {
  const logState = accessLogRetentionLogStore()
  if (logState.warnedMalformedTokens.has(token)) return
  logState.warnedMalformedTokens.add(token)
  logger.warn('Malformed token in AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA; keeping entry for backward compatibility', {
    token,
  })
}

export function resolveCoreResourceKinds(env: Record<string, string | undefined> = process.env): Set<string> {
  const kinds = new Set<string>(DEFAULT_CORE_RESOURCE_KINDS)
  for (const registered of getDefaultCoreAccessLogResourceKinds()) {
    const kind = registered.trim()
    if (kind) kinds.add(kind)
  }
  const extra = env.AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA
  if (!extra) return kinds
  for (const entry of extra.split(',')) {
    const kind = entry.trim()
    if (!kind) continue
    if (!VALID_RESOURCE_KIND_PATTERN.test(kind)) {
      warnMalformedExtraResourceKind(kind)
    }
    kinds.add(kind)
  }
  return kinds
}

function toPositiveNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return parsed
}

function toNonNegativeNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return parsed
}

export interface AccessLogRetentionConfig {
  coreResourceKinds: string[]
  coreRetentionDays: number
  nonCoreRetentionHours: number
  rotateIntervalMs: number
}

export function resolveAccessLogRetentionConfig(
  env: Record<string, string | undefined> = process.env,
): AccessLogRetentionConfig {
  return {
    coreResourceKinds: Array.from(resolveCoreResourceKinds(env)),
    coreRetentionDays: toPositiveNumber(env.AUDIT_LOGS_CORE_RETENTION_DAYS, 7),
    nonCoreRetentionHours: toPositiveNumber(env.AUDIT_LOGS_NON_CORE_RETENTION_HOURS, 8),
    rotateIntervalMs: toNonNegativeNumber(env.AUDIT_LOGS_ROTATE_INTERVAL_MS, 60_000),
  }
}

function logRetentionConfigOnce(env: Record<string, string | undefined> = process.env): void {
  const logState = accessLogRetentionLogStore()
  if (logState.configLogged) return
  logState.configLogged = true
  const config = resolveAccessLogRetentionConfig(env)
  logger.info('Initialized access log retention configuration', {
    coreResourceKinds: config.coreResourceKinds,
    coreRetentionDays: config.coreRetentionDays,
    nonCoreRetentionHours: config.nonCoreRetentionHours,
    rotateIntervalMs: config.rotateIntervalMs,
  })
}

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/
// Postgres has a hard limit of 65k bind parameters per statement. Each access
// log row uses 10 bind values (see INSERT below), so 500 rows × 10 = 5 000
// parameters — well below the limit while keeping memory bounded.
const MAX_BATCH_ROWS = 500

let validationWarningLogged = false
let runtimeValidationAvailable: boolean | null = null

const ACCESS_LOG_WRITE_TRACKER_KEY = Symbol.for('@open-mercato/core.accessLogWritePendingTracker')
const ACCESS_LOG_ROTATION_KEY = Symbol.for('@open-mercato/core.accessLogRotation')

type AccessLogWriteTrackerStore = {
  tracker?: BoundedPendingOperationTracker
}

type AccessLogRotationStore = {
  inFlight: Promise<void> | null
  lastRotatedAt: number | null
}

function accessLogWriteTrackerStore(): AccessLogWriteTrackerStore {
  const globalStore = globalThis as unknown as Record<symbol, AccessLogWriteTrackerStore | undefined>
  globalStore[ACCESS_LOG_WRITE_TRACKER_KEY] ??= {}
  return globalStore[ACCESS_LOG_WRITE_TRACKER_KEY]
}

function accessLogRotationStore(): AccessLogRotationStore {
  const globalStore = globalThis as unknown as Record<symbol, AccessLogRotationStore | undefined>
  globalStore[ACCESS_LOG_ROTATION_KEY] ??= { inFlight: null, lastRotatedAt: null }
  return globalStore[ACCESS_LOG_ROTATION_KEY]
}

function getAccessLogWriteTracker(): BoundedPendingOperationTracker {
  const current = accessLogWriteTrackerStore()
  const configuredCapacity = parsePendingOperationCapacity(process.env.AUDIT_LOGS_MAX_PENDING)
  const capacity = configuredCapacity >= 2 ? configuredCapacity : parsePendingOperationCapacity(undefined)
  if (current.tracker && (current.tracker.capacity === capacity || current.tracker.pending > 0)) {
    return current.tracker
  }
  current.tracker?.dispose()
  current.tracker = createBoundedPendingOperationTracker({
    capacity,
    scopeCapacity: Math.floor(capacity / 2),
    stage: 'service_write',
    onDrop: ({ dropped, totalDropped, backlogDrained }) => {
      logger.warn('Dropped access-log writes because pending capacity was full', {
        backlogDrained,
        capacity,
        dropped,
        totalDropped,
        stage: 'service_write',
      })
    },
    onError: (err) => {
      logger.warn('Access-log write tracker callback failed', { err, stage: 'service_write' })
    },
  })
  return current.tracker
}

export async function flushAccessLog(): Promise<void> {
  await accessLogWriteTrackerStore().tracker?.flush()
  while (accessLogRotationStore().inFlight) {
    await accessLogRotationStore().inFlight
  }
}

/** Test-only: dispose the write tracker and clear retention-rotation state. */
export function resetAccessLogRuntimeStateForTests(): void {
  const trackerState = accessLogWriteTrackerStore()
  trackerState.tracker?.dispose()
  trackerState.tracker = undefined
  const rotationState = accessLogRotationStore()
  rotationState.inFlight = null
  rotationState.lastRotatedAt = null
  const logState = accessLogRetentionLogStore()
  logState.configLogged = false
  logState.warnedMalformedTokens.clear()
}

const isZodRuntimeMissing = (err: unknown) => err instanceof TypeError && typeof err.message === 'string' && err.message.includes('_zod')

type RawEncryptedFields = {
  resourceKind?: unknown
  resourceId?: unknown
  accessType?: unknown
  fieldsJson?: unknown
  contextJson?: unknown
}

function serializeJsonColumn(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    try {
      JSON.parse(value)
      return value
    } catch {
      return JSON.stringify(value)
    }
  }
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

export class AccessLogService {
  constructor(private readonly em: EntityManager) {
    logRetentionConfigOnce()
  }

  async log(input: AccessLogCreateInput): Promise<AccessLog | null> {
    const admission = getAccessLogWriteTracker().tryStart(() => this.logInternal(input), [this.admissionScope(input)])
    return admission.accepted ? admission.promise : null
  }

  async logMany(inputs: AccessLogCreateInput[]): Promise<number> {
    if (!Array.isArray(inputs) || inputs.length === 0) return 0
    const admission = getAccessLogWriteTracker().tryStart(() => this.logManyInternal(inputs), inputs.map((input) => this.admissionScope(input)))
    return admission.accepted ? admission.promise : 0
  }

  private admissionScope(input: AccessLogCreateInput): string {
    return typeof input?.tenantId === 'string' && UUID_REGEX.test(input.tenantId)
      ? input.tenantId.toLowerCase()
      : ''
  }

  flush(): Promise<void> {
    return flushAccessLog()
  }

  private async logManyInternal(inputs: AccessLogCreateInput[]): Promise<number> {
    // Parsing in parallel matches the legacy fan-out `Promise.all(map(...service.log()))`
    // path's wall-clock; the previous sequential loop made batched writes slower than
    // un-batched on tenants with encryption enabled and pushed UI integration tests
    // over their dialog-stability budget.
    const parsedResults = await Promise.all(inputs.map((input) => this.parseInput(input)))
    const normalized: AccessLogCreateInput[] = []
    for (const parsed of parsedResults) {
      if (parsed) normalized.push(parsed)
    }
    if (!normalized.length) return 0

    let written = 0
    for (let offset = 0; offset < normalized.length; offset += MAX_BATCH_ROWS) {
      const chunk = normalized.slice(offset, offset + MAX_BATCH_ROWS)
      written += await this.writeChunk(chunk)
    }
    if (written > 0) {
      const fork = this.em.fork({ useContext: true })
      await this.rotate(fork)
    }
    return written
  }

  private async writeChunk(chunk: AccessLogCreateInput[]): Promise<number> {
    if (!chunk.length) return 0
    const fork = this.em.fork({ useContext: true })
    const encryption = resolveTenantEncryptionService(fork as any)
    const createdAt = new Date()

    // Encrypt every row in parallel so encryption-enabled tenants do not pay
    // the N-rows × per-row latency penalty that the previous sequential
    // for-of loop introduced. The legacy `service.log()` fan-out resolved
    // its 50 encryption calls concurrently via `Promise.all`; preserve that
    // characteristic here so the batched single-INSERT path is strictly
    // faster than the legacy parallel-INSERTs path.
    type PreparedRow = {
      tenantId: string | null
      organizationId: string | null
      data: AccessLogCreateInput
      fields: unknown[] | null
      context: Record<string, unknown> | null
      encrypted: RawEncryptedFields | null
    }
    const prepared: PreparedRow[] = await Promise.all(
      chunk.map(async (data) => {
        const fields = Array.isArray(data.fields) && data.fields.length ? data.fields : null
        const context = data.context && Object.keys(data.context).length ? data.context : null
        const tenantId = data.tenantId ?? null
        const organizationId = data.organizationId ?? null
        const encrypted = encryption
          ? ((await encryption.encryptEntityPayload(
              E.audit_logs.access_log,
              {
                resourceKind: data.resourceKind,
                resourceId: data.resourceId,
                accessType: data.accessType,
                fieldsJson: fields,
                contextJson: context,
              },
              tenantId,
              organizationId,
              { em: fork },
            )) as RawEncryptedFields)
          : null
        return { tenantId, organizationId, data, fields, context, encrypted }
      }),
    )

    const placeholders: string[] = []
    const params: unknown[] = []
    for (const row of prepared) {
      const { tenantId, organizationId, data, fields, context, encrypted } = row
      const resourceKindOut = encrypted?.resourceKind ?? data.resourceKind
      const resourceIdOut = encrypted?.resourceId ?? data.resourceId
      const accessTypeOut = encrypted?.accessType ?? data.accessType
      const fieldsOut = encrypted?.fieldsJson ?? fields
      const contextOut = encrypted?.contextJson ?? context
      placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      params.push(
        tenantId,
        organizationId,
        data.actorUserId ?? null,
        resourceKindOut,
        resourceIdOut,
        accessTypeOut,
        serializeJsonColumn(fieldsOut),
        serializeJsonColumn(contextOut),
        createdAt,
        null,
      )
    }
    if (!placeholders.length) return 0
    const sql = `insert into "access_logs" ("tenant_id", "organization_id", "actor_user_id", "resource_kind", "resource_id", "access_type", "fields_json", "context_json", "created_at", "deleted_at") values ${placeholders.join(', ')}`
    await fork.getConnection().execute(sql, params)
    return chunk.length
  }

  private async parseInput(input: AccessLogCreateInput): Promise<AccessLogCreateInput | null> {
    const schema = accessLogCreateSchema as typeof accessLogCreateSchema & { _zod?: unknown }
    const canValidate = Boolean(schema && typeof schema.parse === 'function')
    const shouldValidate = canValidate && runtimeValidationAvailable !== false
    if (shouldValidate) {
      try {
        const data = schema.parse(input)
        runtimeValidationAvailable = true
        return data
      } catch (err) {
        if (!isZodRuntimeMissing(err) && !validationWarningLogged) {
          validationWarningLogged = true
          logger.warn('Falling back to permissive access log payload parser', { err })
        }
        if (isZodRuntimeMissing(err)) runtimeValidationAvailable = false
        return this.normalizeInput(input)
      }
    }
    return this.normalizeInput(input)
  }

  private async logInternal(input: AccessLogCreateInput): Promise<AccessLog | null> {
    const data = await this.parseInput(input)
    if (!data) return null
    const fork = this.em.fork({ useContext: true })
    const fields = Array.isArray(data.fields) && data.fields.length ? data.fields : null
    const context = data.context && Object.keys(data.context).length ? data.context : null
    const createdAt = new Date()
    const tenantId = data.tenantId ?? null
    const organizationId = data.organizationId ?? null

    const encryption = resolveTenantEncryptionService(fork as any)
    const encrypted = encryption
      ? ((await encryption.encryptEntityPayload(
          E.audit_logs.access_log,
          {
            resourceKind: data.resourceKind,
            resourceId: data.resourceId,
            accessType: data.accessType,
            fieldsJson: fields,
            contextJson: context,
          },
          tenantId,
          organizationId,
          { em: fork },
        )) as RawEncryptedFields)
      : null

    const payload = {
      resourceKind: encrypted?.resourceKind ?? data.resourceKind,
      resourceId: encrypted?.resourceId ?? data.resourceId,
      accessType: encrypted?.accessType ?? data.accessType,
      fieldsJson: encrypted?.fieldsJson ?? fields,
      contextJson: encrypted?.contextJson ?? context,
    }

    const rows = await fork.getConnection().execute(
      `insert into "access_logs" ("tenant_id", "organization_id", "actor_user_id", "resource_kind", "resource_id", "access_type", "fields_json", "context_json", "created_at", "deleted_at") values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning "id"`,
      [
        tenantId,
        organizationId,
        data.actorUserId ?? null,
        payload.resourceKind,
        payload.resourceId,
        payload.accessType,
        serializeJsonColumn(payload.fieldsJson),
        serializeJsonColumn(payload.contextJson),
        createdAt,
        null,
      ],
    )
    await this.rotate(fork)
    const id = Array.isArray(rows) && rows.length > 0 ? rows[0]?.id ?? null : null
    if (!id) return null
    const entry = fork.create(AccessLog, {
      id,
      tenantId: data.tenantId ?? null,
      organizationId: data.organizationId ?? null,
      actorUserId: data.actorUserId ?? null,
      resourceKind: data.resourceKind,
      resourceId: data.resourceId,
      accessType: data.accessType,
      fieldsJson: fields,
      contextJson: context,
      createdAt,
    })
    return entry
  }

  private normalizeInput(input: Partial<AccessLogCreateInput> | null | undefined): AccessLogCreateInput {
    if (!input) {
      return {
        tenantId: null,
        organizationId: null,
        actorUserId: null,
        resourceKind: 'unknown',
        resourceId: 'unknown',
        accessType: 'unknown',
        fields: undefined,
        context: undefined,
      }
    }
    const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/
    const toNullableUuid = (value: unknown) => {
      if (typeof value !== 'string' || value.length === 0) return null
      const candidate = value.startsWith('api_key:') ? value.slice('api_key:'.length) : value
      return UUID_REGEX.test(candidate) ? candidate : null
    }
    const fields = Array.isArray(input.fields)
      ? input.fields.filter((f): f is string => typeof f === 'string' && f.length > 0)
      : undefined
    const context = typeof input.context === 'object' && input.context !== null
      ? input.context as Record<string, unknown>
      : undefined
    return {
      tenantId: toNullableUuid(input.tenantId),
      organizationId: toNullableUuid(input.organizationId),
      actorUserId: toNullableUuid(input.actorUserId),
      resourceKind: String(input.resourceKind || 'unknown'),
      resourceId: String(input.resourceId || 'unknown'),
      accessType: String(input.accessType || 'unknown'),
      fields,
      context,
    }
  }

  /**
   * Lists access-log entries inside `scope`. `none` returns an empty page before any query
   * is built. Scope ids are parsed with the list schema, so a non-UUID id fails with the
   * same `ZodError` paths (`tenantId` / `organizationId`) as the deprecated `list`.
   */
  async listScoped(scope: ReadScope, filters: AccessLogScopedFilters = {}) {
    const data = normalizeReadScopeData(scope)
    const tenantId = data.kind === 'tenant' ? data.tenantId : undefined
    const organizationIds = data.kind !== 'none' && data.organizations.kind === 'some' ? data.organizations.ids : []
    const parsed = accessLogListSchema.parse({
      ...filters,
      tenantId,
      organizationId: organizationIds.length === 1 ? organizationIds[0] : undefined,
      organizationIds: organizationIds.length > 1 ? [...organizationIds] : undefined,
    })
    const pageSize = parsed.pageSize ?? parsed.limit ?? 50
    const page = parsed.page ?? 1
    if (isNoneScope(data)) return { items: [] as AccessLog[], total: 0, page, pageSize, totalPages: 1 }
    const scopeFilter = readScopeToMikroFilter(data, { tenantField: 'tenantId', organizationField: 'organizationId' })
    return this.findPage(scopeFilter, parsed, page, pageSize)
  }

  /**
   * @deprecated Use `listScoped(scope, filters)`. Optional `tenantId` / `organizationId` /
   * `organizationIds` read as "no restriction". Removed no earlier than 0.13.0.
   * earliest-removal=0.13.0
   */
  async list(query: Partial<AccessLogListQuery>) {
    const parsed = accessLogListSchema.parse({
      ...query,
    })

    const pageSize = parsed.pageSize ?? parsed.limit ?? 50
    const page = parsed.page ?? 1

    const scopeFilter: Record<string, unknown> = {}
    if (parsed.tenantId) scopeFilter.tenantId = parsed.tenantId
    if (parsed.organizationId) {
      scopeFilter.organizationId = parsed.organizationId
    } else if (parsed.organizationIds) {
      if (parsed.organizationIds.length === 0) return { items: [], total: 0, page, pageSize, totalPages: 1 }
      scopeFilter.organizationId = { $in: Array.from(new Set(parsed.organizationIds)) }
    }
    return this.findPage(scopeFilter, parsed, page, pageSize)
  }

  private async findPage(scopeFilter: Record<string, unknown>, parsed: AccessLogListQuery, page: number, pageSize: number) {
    const where: FilterQuery<AccessLog> = { ...scopeFilter, deletedAt: null }
    if (parsed.actorUserId) where.actorUserId = parsed.actorUserId
    if (parsed.resourceKind) where.resourceKind = parsed.resourceKind
    if (parsed.accessType) where.accessType = parsed.accessType
    if (parsed.before) where.createdAt = { ...(where.createdAt as Record<string, any> | undefined), $lt: parsed.before } as any
    if (parsed.after) where.createdAt = { ...(where.createdAt as Record<string, any> | undefined), $gt: parsed.after } as any

    const offset = (page - 1) * pageSize

    const [items, total] = await this.em.findAndCount(
      AccessLog,
      where,
      {
        orderBy: { createdAt: 'desc', id: 'desc' },
        limit: pageSize,
        offset,
      },
    )

    // Encrypted jsonb columns (`fields_json`, `context_json`) come back as raw
    // JSON strings from the encryption subscriber after issue #1810 follow-up
    // (entity-field decryption no longer auto-parses). Restore the structured
    // shape on read so API consumers see typed objects/arrays.
    for (const item of items) {
      const rawFieldsJson = (item as { fieldsJson?: unknown }).fieldsJson
      if (typeof rawFieldsJson === 'string') {
        const parsed = parseDecryptedFieldValue(rawFieldsJson)
        item.fieldsJson = Array.isArray(parsed) ? (parsed as string[]) : null
      }
      const rawContextJson = (item as { contextJson?: unknown }).contextJson
      if (typeof rawContextJson === 'string') {
        const parsed = parseDecryptedFieldValue(rawContextJson)
        item.contextJson = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null
      }
    }

    const totalPages = Math.max(1, Math.ceil((total || 0) / (pageSize || 1)))
    return { items, total, page, pageSize, totalPages }
  }

  // Rotation runs after every successful write; without a gate that means two
  // DELETE statements per CRUD GET. Amortize to one rotation per interval per
  // process — `0` opts back into rotate-on-every-write (test harnesses).
  private async rotate(fork: EntityManager): Promise<void> {
    const rotationState = accessLogRotationStore()
    if (rotationState.inFlight) return
    const config = resolveAccessLogRetentionConfig(process.env)
    const now = Date.now()
    if (
      config.rotateIntervalMs > 0
      && rotationState.lastRotatedAt !== null
      && now - rotationState.lastRotatedAt < config.rotateIntervalMs
    ) return
    rotationState.lastRotatedAt = now
    const rotation = this.performRotation(fork, now, config).finally(() => {
      if (rotationState.inFlight === rotation) rotationState.inFlight = null
    })
    rotationState.inFlight = rotation
    return rotation
  }

  private async performRotation(
    fork: EntityManager,
    now: number,
    config: AccessLogRetentionConfig,
  ): Promise<void> {
    const coreRetentionMs = config.coreRetentionDays * 24 * 60 * 60 * 1000
    const nonCoreRetentionMs = config.nonCoreRetentionHours * 60 * 60 * 1000
    const coreCutoff = new Date(now - coreRetentionMs)
    const nonCoreCutoff = new Date(now - nonCoreRetentionMs)
    try {
      if (config.coreResourceKinds.length > 0) {
        await fork.nativeDelete(AccessLog, {
          resourceKind: { $in: config.coreResourceKinds },
          createdAt: { $lt: coreCutoff },
        })
      }
      await fork.nativeDelete(AccessLog, {
        resourceKind: { $nin: config.coreResourceKinds },
        createdAt: { $lt: nonCoreCutoff },
      })
    } catch (err) {
      logger.warn('Failed to rotate access logs', { err })
    }
  }
}

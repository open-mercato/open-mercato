import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { isDeepStrictEqual } from 'node:util'
import {
  findAndCountWithDecryption,
  findOneWithDecryption,
  findWithDecryption,
} from '@open-mercato/shared/lib/encryption/find'
import { AiPendingAction } from '../entities'
import {
  AI_PENDING_ACTION_ALLOWED_TRANSITIONS,
  AI_RAW_TOOL_AGENT_ID,
  AiPendingActionStateError,
  resolveAiPendingActionTtlSeconds,
  type AiPendingActionChannel,
  type AiPendingActionExecutionResult,
  type AiPendingActionFailedRecord,
  type AiPendingActionFieldDiff,
  type AiPendingActionQueueMode,
  type AiPendingActionRecordDiff,
  type AiPendingActionStatus,
} from '../../lib/pending-action-types'
import {
  AiPendingActionExecutionActiveError,
  isPendingActionExecutionActive,
  tryFencePendingActionExecutionInTransaction,
  withPendingActionExecutionLease,
  type PendingActionExecutionLeaseScope,
} from '../../lib/pending-action-execution-lease'

export interface AiPendingActionContext {
  canApproveAny?: boolean
  tenantId: string
  organizationId?: string | null
  userId?: string | null
}

export interface AiPendingActionCreateInput {
  agentId: string
  toolName: string
  idempotencyKey: string
  /** A client effect is bound to the first decision, including terminal states. */
  retainDecision?: boolean
  createdByUserId: string
  normalizedInput: Record<string, unknown>
  conversationId?: string | null
  targetEntityType?: string | null
  targetRecordId?: string | null
  fieldDiff?: AiPendingActionFieldDiff[]
  records?: AiPendingActionRecordDiff[] | null
  sideEffectsSummary?: string | null
  recordVersion?: string | null
  attachmentIds?: string[]
  queueMode?: AiPendingActionQueueMode
  channel?: AiPendingActionChannel
  apiKeyId?: string | null
  correlationId?: string | null
  /** Optional explicit TTL in seconds; overrides the env/default TTL. */
  ttlSeconds?: number
  /** Optional explicit `now` for deterministic tests. */
  now?: Date
}

export interface AiPendingActionCreateResult {
  row: AiPendingAction
  /**
   * True when `row` is an existing row returned as-is (a still-`pending`
   * row, or a `confirmed`/`executing` row whose mutation already ran) —
   * i.e. no new row was inserted.
   */
  reused: boolean
}

export interface AiPendingActionCreateOutcome {
  row: AiPendingAction
  created: boolean
}

export interface AiPendingActionApproverScope {
  tenantId: string
  organizationId?: string | null
}

export interface AiPendingActionViewer {
  userId: string
  canApproveAny: boolean
}

export interface AiPendingActionListFilters {
  status?: AiPendingActionStatus
  channel?: AiPendingActionChannel
  toolName?: string
  mine?: boolean
}

export interface AiPendingActionListPage {
  page: number
  pageSize: number
}

export interface AiPendingActionListResult {
  items: AiPendingAction[]
  total: number
}

const AI_PENDING_ACTION_LIST_MAX_PAGE_SIZE = 100

export function canViewerAccessPendingAction(
  row: Pick<AiPendingAction, 'createdByUserId' | 'channel'>,
  viewer: AiPendingActionViewer,
): boolean {
  if (!viewer?.userId) return false
  if (row.createdByUserId === viewer.userId) return true
  return (row.channel ?? 'agent') !== 'agent' && viewer.canApproveAny === true
}

export interface AiPendingActionSetStatusExtra {
  expectedStatus?: AiPendingActionStatus
  resolvedByUserId?: string | null
  executionResult?: AiPendingActionExecutionResult | null
  failedRecords?: AiPendingActionFailedRecord[] | null
  /**
   * When true and the row is currently in `executing`, require that no live
   * worker holds the execution lease (in-process or PostgreSQL advisory lock)
   * before committing the transition; throws {@link AiPendingActionExecutionActiveError}
   * otherwise.
   */
  requireExecutionIdle?: boolean
  /** Optional explicit `now` for deterministic tests. */
  now?: Date
}

/**
 * Persistent store for the Phase 3 WS-C mutation approval gate (Step 5.5).
 *
 * Responsibilities:
 * - Create new pending rows with a TTL-derived `expiresAt`, honoring
 *   idempotency within the window (same `idempotencyKey` returns the same
 *   row as long as it is still `pending`; any terminal state mints a new row).
 * - Tenant-scoped lookups for the confirm/cancel/reconnect routes and the
 *   in-app UI's "open actions" list. `getById`, `listPendingForAgent` and
 *   `setStatus` are also owner-scoped: they match the row's
 *   `createdByUserId` against `ctx.userId`, so only the proposing user can
 *   read or resolve it. `setStatus` exempts non-`agent` channel rows (MCP,
 *   tools-api), which an approver resolves under their own identity after
 *   `getByIdForApprover` has authorized them. System callers (the expiry sweeper) pass
 *   `userId: null` to skip the owner filter; a missing or non-UUID
 *   `userId` (for example an API-key subject) matches no row.
 * - State-machine enforcement: `setStatus` rejects illegal transitions via
 *   {@link AiPendingActionStateError}. The runtime callers translate this
 *   to a 409 Conflict response.
 * - `listExpired` for the cleanup worker (Step 5.12).
 *
 * Every read goes through `findOneWithDecryption` / `findWithDecryption`
 * because `normalized_input`, `field_diff` and `records` are declared in the
 * module's `encryption.ts` and are encrypted at rest when tenant data
 * encryption is enabled.
 */
export class AiPendingActionRepository {
  constructor(private readonly em: EntityManager) {}

  async create(
    input: AiPendingActionCreateInput,
    ctx: AiPendingActionContext,
  ): Promise<AiPendingActionCreateResult> {
    if (!ctx?.tenantId) {
      throw new Error('AiPendingActionRepository.create requires tenantId')
    }
    if (!input?.agentId) {
      throw new Error('AiPendingActionRepository.create requires agentId')
    }
    if (!input?.toolName) {
      throw new Error('AiPendingActionRepository.create requires toolName')
    }
    if (!input?.idempotencyKey) {
      throw new Error(
        'AiPendingActionRepository.create requires idempotencyKey',
      )
    }
    if (!input?.createdByUserId) {
      throw new Error(
        'AiPendingActionRepository.create requires createdByUserId',
      )
    }

    const now = input.now ?? new Date()
    const ttlSeconds = Math.max(
      1,
      Math.floor(
        typeof input.ttlSeconds === 'number' && Number.isFinite(input.ttlSeconds)
          ? input.ttlSeconds
          : resolveAiPendingActionTtlSeconds(),
      ),
    )
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000)

    return this.em.transactional(async (tx) => {
      const existing = await findOneWithDecryption<AiPendingAction>(
        tx as unknown as EntityManager,
        AiPendingAction,
        {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId ?? null,
          idempotencyKey: input.idempotencyKey,
        } as any,
        {
          orderBy: { createdAt: 'desc' } as any,
          // Serialize the supersede/confirm decision against a concurrent
          // confirm of the same row: the confirm path locks the row through
          // `setStatus`, so whoever gets the lock first wins and the other
          // re-reads the resulting state instead of clobbering it.
          lockMode: LockMode.PESSIMISTIC_WRITE,
          refresh: true,
        },
        {
          tenantId: ctx.tenantId ?? null,
          organizationId: ctx.organizationId ?? null,
        },
      )
      if (existing && input.retainDecision) return { row: existing, reused: true }
      if (
        existing &&
        existing.status === 'pending' &&
        isDeepStrictEqual(normalizePreview(existing), normalizePreview(input))
      ) {
        return { row: existing, reused: true }
      }
      const isRawToolRow =
        (input.channel ?? 'agent') !== 'agent' && input.agentId === AI_RAW_TOOL_AGENT_ID
      if (existing?.status === 'executing') return { row: existing, reused: true }
      if (existing?.status === 'confirmed') {
        const awaitingResult = existing.executionResult == null
        const withinDedupeWindow = !isRawToolRow && now < existing.expiresAt
        if (awaitingResult || withinDedupeWindow) return { row: existing, reused: true }
      }
      // A `pending` row that reached this point carries the same key but a
      // DIFFERENT preview, so its approval card showed a diff that would no
      // longer run. It must stop being executable before the replacement is
      // inserted: leaving it `pending` would let the stale card confirm a
      // mutation the operator never reviewed. Move it to the terminal
      // `cancelled` state (the superseding entry is the replacement, not a
      // second approval) while keeping the row readable for card history.
      //
      // A terminal (`failed`/`cancelled`/`expired`) row, or a stale
      // completed row past its dedupe window, would also
      // collide on the same unique index when we insert a fresh one with
      // the same key — which happens whenever the operator clicks "Fix
      // with AI" and the model retries the SAME tool with the SAME args,
      // or simply repeats the same arguments later. Re-key the stale row
      // (instead of deleting it) so a retry can always proceed: the stale
      // row's own card keeps resolving to its terminal/prior state via a
      // GET by id, rather than 404ing.
      if (existing) {
        if (existing.status === 'pending') {
          existing.status = 'cancelled'
          existing.resolvedAt = existing.resolvedAt ?? now
        }
        existing.idempotencyKey = `${existing.idempotencyKey}:superseded:${existing.id}`
        await tx.persist(existing).flush()
      }
      const row = tx.create(AiPendingAction, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        agentId: input.agentId,
        toolName: input.toolName,
        conversationId: input.conversationId ?? null,
        targetEntityType: input.targetEntityType ?? null,
        targetRecordId: input.targetRecordId ?? null,
        normalizedInput: input.normalizedInput ?? {},
        fieldDiff: Array.isArray(input.fieldDiff) ? input.fieldDiff : [],
        records: normalizeRecords(input.records),
        failedRecords: null,
        sideEffectsSummary: input.sideEffectsSummary ?? null,
        recordVersion: input.recordVersion ?? null,
        attachmentIds: Array.isArray(input.attachmentIds)
          ? input.attachmentIds
          : [],
        idempotencyKey: input.idempotencyKey,
        createdByUserId: input.createdByUserId,
        status: 'pending' as AiPendingActionStatus,
        queueMode: (input.queueMode ?? 'inline') as AiPendingActionQueueMode,
        channel: input.channel ?? 'agent',
        apiKeyId: input.apiKeyId ?? null,
        correlationId: input.correlationId ?? null,
        executionResult: null,
        createdAt: now,
        expiresAt,
        resolvedAt: null,
        resolvedByUserId: null,
      } as unknown as AiPendingAction)
      await tx.persist(row).flush()
      return { row, reused: false }
    })
  }

  async createOrReuse(
    input: AiPendingActionCreateInput,
    ctx: AiPendingActionContext,
  ): Promise<AiPendingActionCreateOutcome> {
    try {
      const { row, reused } = await this.create(input, ctx)
      return { row, created: !reused }
    } catch (error) {
      // Two workers can both observe an absent row. After the losing
      // transaction rolls back, recover the winner via the scoped unique key.
      if (input.retainDecision && error instanceof UniqueConstraintViolationException) {
        const winner = await this.findDecision(input.idempotencyKey, ctx)
        if (winner) return { row: winner, created: false }
      }
      throw error
    }
  }

  async findDecision(idempotencyKey: string, ctx: AiPendingActionContext): Promise<AiPendingAction | null> {
    const owner = resolveOwnerScope(ctx)
    if (!idempotencyKey || !ctx.tenantId || !owner?.createdByUserId) return null
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId ?? null }
    return findOneWithDecryption(
      this.em, AiPendingAction, { idempotencyKey, ...scope, ...owner },
      { refresh: true }, scope,
    )
  }

  async getById(
    id: string,
    ctx: AiPendingActionContext,
  ): Promise<AiPendingAction | null> {
    if (!id || !ctx?.tenantId) return null
    const owner = resolveOwnerScope(ctx)
    if (!owner) return null
    const row = await findOneWithDecryption<AiPendingAction>(
      this.em,
      AiPendingAction,
      {
        id,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        ...owner,
      } as any,
      { refresh: true },
      {
        tenantId: ctx.tenantId ?? null,
        organizationId: ctx.organizationId ?? null,
      },
    )
    return row ?? null
  }

  async getByIdForApprover(
    id: string,
    scope: AiPendingActionApproverScope,
    viewer: AiPendingActionViewer,
  ): Promise<AiPendingAction | null> {
    const row = await this.getById(id, { ...scope, userId: null })
    if (!row) return null
    return canViewerAccessPendingAction(row, viewer) ? row : null
  }

  async listForCaller(
    scope: AiPendingActionApproverScope,
    viewer: AiPendingActionViewer,
    filters: AiPendingActionListFilters,
    page: AiPendingActionListPage,
  ): Promise<AiPendingActionListResult> {
    if (!scope?.tenantId || !viewer?.userId) return { items: [], total: 0 }
    const pageSize = Math.max(
      1,
      Math.min(Math.floor(page?.pageSize || 1), AI_PENDING_ACTION_LIST_MAX_PAGE_SIZE),
    )
    const pageNumber = Math.max(1, Math.floor(page?.page || 1))
    const where: Record<string, unknown> = {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    }
    if (filters?.status) where.status = filters.status
    if (filters?.channel) where.channel = filters.channel
    if (filters?.toolName) where.toolName = filters.toolName
    if (filters?.mine || !viewer.canApproveAny) {
      where.createdByUserId = viewer.userId
    } else {
      where.$or = [
        { createdByUserId: viewer.userId },
        { channel: { $ne: 'agent' } },
      ]
    }
    const [items, total] = await findAndCountWithDecryption<AiPendingAction>(
      this.em,
      AiPendingAction,
      where as FilterQuery<AiPendingAction>,
      {
        orderBy: { createdAt: 'desc' },
        limit: pageSize,
        offset: (pageNumber - 1) * pageSize,
      },
      {
        tenantId: scope.tenantId ?? null,
        organizationId: scope.organizationId ?? null,
      },
    )
    return { items, total }
  }

  async listPendingForAgent(
    agentId: string,
    ctx: AiPendingActionContext,
    limit: number = 50,
  ): Promise<AiPendingAction[]> {
    if (!agentId || !ctx?.tenantId) return []
    const owner = resolveOwnerScope(ctx)
    if (!owner) return []
    const capped = Math.max(1, Math.min(Math.floor(limit), 200))
    const rows = await findWithDecryption<AiPendingAction>(
      this.em,
      AiPendingAction,
      {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        agentId,
        status: 'pending',
        ...owner,
      } as any,
      {
        orderBy: { createdAt: 'desc' } as any,
        limit: capped,
      },
      {
        tenantId: ctx.tenantId ?? null,
        organizationId: ctx.organizationId ?? null,
      },
    )
    return rows
  }

  async setStatus(
    id: string,
    nextStatus: AiPendingActionStatus,
    ctx: AiPendingActionContext,
    extra?: AiPendingActionSetStatusExtra,
  ): Promise<AiPendingAction> {
    if (!ctx?.tenantId) {
      throw new Error('AiPendingActionRepository.setStatus requires tenantId')
    }
    if (!id) {
      throw new Error('AiPendingActionRepository.setStatus requires id')
    }
    const owner = resolveStatusOwnerScope(ctx)
    return this.em.transactional(async (tx) => {
      const existing = owner
        ? await findOneWithDecryption<AiPendingAction>(
            tx as unknown as EntityManager,
            AiPendingAction,
            {
              id,
              tenantId: ctx.tenantId,
              organizationId: ctx.organizationId ?? null,
              ...owner,
            } as any,
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            {
              tenantId: ctx.tenantId ?? null,
              organizationId: ctx.organizationId ?? null,
            },
          )
        : null
      if (!existing) {
        throw new Error(`AiPendingAction not found: ${id}`)
      }
      if (extra?.expectedStatus && existing.status !== extra.expectedStatus) {
        throw new AiPendingActionStateError(existing.status, nextStatus)
      }
      if (existing.status === nextStatus) {
        return existing
      }
      const allowed = AI_PENDING_ACTION_ALLOWED_TRANSITIONS[existing.status] ?? []
      if (!allowed.includes(nextStatus) || (nextStatus === 'executing' && existing.executionResult != null)) {
        throw new AiPendingActionStateError(existing.status, nextStatus)
      }
      if (extra?.requireExecutionIdle === true && existing.status === 'executing') {
        const fenced = await tryFencePendingActionExecutionInTransaction(
          tx as unknown as EntityManager,
          { tenantId: ctx.tenantId, pendingActionId: id },
        )
        if (!fenced) {
          throw new AiPendingActionExecutionActiveError(id)
        }
      }
      const now = extra?.now ?? new Date()
      existing.status = nextStatus
      if (
        nextStatus === 'executing' ||
        nextStatus === 'confirmed' ||
        nextStatus === 'cancelled' ||
        nextStatus === 'expired' ||
        nextStatus === 'failed'
      ) {
        existing.resolvedAt = existing.resolvedAt ?? now
        if (extra && Object.prototype.hasOwnProperty.call(extra, 'resolvedByUserId')) {
          existing.resolvedByUserId = extra.resolvedByUserId ?? null
        } else if (nextStatus === 'expired') {
          existing.resolvedByUserId = null
        }
      }
      if (extra && Object.prototype.hasOwnProperty.call(extra, 'executionResult')) {
        existing.executionResult = extra.executionResult ?? null
      }
      if (extra && Object.prototype.hasOwnProperty.call(extra, 'failedRecords')) {
        existing.failedRecords = normalizeFailedRecords(extra.failedRecords)
      }
      await tx.persist(existing).flush()
      return existing
    })
  }

  async withExecutionLease<T>(
    scope: PendingActionExecutionLeaseScope,
    fn: () => Promise<T>,
  ): Promise<T> {
    return withPendingActionExecutionLease(this.em, scope, fn)
  }

  async isExecutionActive(
    scope: PendingActionExecutionLeaseScope,
  ): Promise<boolean> {
    return isPendingActionExecutionActive(this.em, scope)
  }

  async listExpired(
    ctx: AiPendingActionContext,
    now: Date,
    limit: number = 100,
  ): Promise<AiPendingAction[]> {
    if (!ctx?.tenantId) return []
    const capped = Math.max(1, Math.min(Math.floor(limit), 500))
    const rows = await findWithDecryption<AiPendingAction>(
      this.em,
      AiPendingAction,
      {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId ?? null,
        status: 'pending',
        expiresAt: { $lt: now } as any,
      } as any,
      {
        orderBy: { expiresAt: 'asc' } as any,
        limit: capped,
      },
      {
        tenantId: ctx.tenantId ?? null,
        organizationId: ctx.organizationId ?? null,
      },
    )
    return rows
  }
}

function normalizePreview(input: AiPendingActionCreateInput): unknown {
  return JSON.parse(JSON.stringify({
    targetEntityType: input.targetEntityType ?? null,
    targetRecordId: input.targetRecordId ?? null,
    recordVersion: input.recordVersion ?? null,
    fieldDiff: [...(input.fieldDiff ?? [])].sort((left, right) => left.field.localeCompare(right.field)),
    records: normalizeRecords(input.records)?.map((record) => ({
      ...record,
      fieldDiff: [...record.fieldDiff].sort((left, right) => left.field.localeCompare(right.field)),
    })).sort((left, right) => left.recordId.localeCompare(right.recordId)) ?? null,
  }))
}

const OWNER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function resolveOwnerScope(ctx: AiPendingActionContext): { createdByUserId?: string } | null {
  if (ctx.userId === null) return {}
  if (typeof ctx.userId === 'string' && OWNER_ID_PATTERN.test(ctx.userId)) {
    return { createdByUserId: ctx.userId }
  }
  return null
}

function resolveStatusOwnerScope(ctx: AiPendingActionContext): Record<string, unknown> | null {
  const owner = resolveOwnerScope(ctx)
  if (!owner || !owner.createdByUserId || ctx.canApproveAny !== true) return owner
  return { $or: [{ createdByUserId: owner.createdByUserId }, { channel: { $ne: 'agent' } }] }
}

function normalizeRecords(
  records: AiPendingActionRecordDiff[] | null | undefined,
): AiPendingActionRecordDiff[] | null {
  if (!Array.isArray(records) || records.length === 0) return null
  return records
}

function normalizeFailedRecords(
  failed: AiPendingActionFailedRecord[] | null | undefined,
): AiPendingActionFailedRecord[] | null {
  if (!Array.isArray(failed) || failed.length === 0) return null
  return failed
}

export default AiPendingActionRepository

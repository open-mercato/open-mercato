/**
 * Operational retention for the `forms` module (WP7 Phase 5).
 *
 * Covers two installation-wide rules driven from the `forms-retention-purge` queue:
 *  1. `forms_form_submission` (+ revisions, uploads, PDF snapshot, invitations,
 *     and per-submission access-audit IP/UA) past each form's configured
 *     `retention_days`, erased in place via `AnonymizeService.anonymize(..., { mode: 'erasure' })`.
 *     Forms with `retention_days == null` or `<= 0` keep submissions forever
 *     (per-form opt-in). `OM_FORMS_SUBMISSION_RETENTION_ENABLED=false` disables
 *     scheduled submission retention completely. `forms_consent_record` rows stay
 *     intact as legal proof of consent.
 *  2. `forms_form_access_audit` installation-wide deletion past
 *     `OM_FORMS_FORMS_FORM_ACCESS_AUDIT_RETENTION_DAYS` (default 365 days; `0`
 *     disables the rule).
 */

import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  createRetentionBudget,
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  enqueueRetentionContinuation,
  extractAffectedRowCount,
  pruneInBatches,
  retentionContinuationCoalesceKey,
  type PruneInBatchesResult,
  type RetentionBudget,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerRetentionSchedule,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  readRetentionDays,
  type ReadRetentionWindowOptions,
  type RetentionEnv,
} from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import { Form, FormSubmission, FormVersion } from '../data/entities'
import { emitFormsEvent } from '../events'
import { isAnonymizeServiceError, type AnonymizeService } from '../services/anonymize-service'

export const FORMS_MODULE_ID = 'forms'
export const FORMS_SUBMISSION_TABLE = 'forms_form_submission'
export const FORMS_ACCESS_AUDIT_TABLE = 'forms_form_access_audit'
export const FORMS_RETENTION_PURGE_QUEUE = 'forms-retention-purge'
export const FORMS_RETENTION_PURGE_WORKER_ID = 'forms:retention-purge'
export const FORMS_RETENTION_SCHEDULE_KEY = 'forms:retention-purge'
export const FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR = 'OM_FORMS_SUBMISSION_RETENTION_ENABLED'
export const FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR = 'OM_FORMS_FORMS_FORM_ACCESS_AUDIT_RETENTION_DAYS'
export const DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS = 365
export const DEFAULT_FORMS_SUBMISSION_BATCH_SIZE = 100
export const DEFAULT_FORMS_ACCESS_AUDIT_BATCH_SIZE = DEFAULT_RETENTION_BATCH_SIZE

const MAX_SUBMISSION_BATCH_SIZE = 1000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const logger = createLogger(FORMS_MODULE_ID).child({ component: 'retention' })

const uuidScopeIdSchema = z
  .string()
  .trim()
  .regex(UUID_RE, 'Scope identifier must be a valid UUID')

export const formsRetentionScopeSchema = z
  .object({
    organizationId: uuidScopeIdSchema,
    tenantId: uuidScopeIdSchema,
  })
  .strict()

const batchSizeSchema = z.number().finite().positive().optional()

/**
 * Scheduled system ticks receive `{}` directly or `{}` wrapped by
 * `buildQueueTargetPayload` (`tenantId: null`, `organizationId: null`, `_idempotencyKey`).
 */
export const formsRetentionSystemPayloadSchema = z
  .object({
    tenantId: z.null().optional(),
    organizationId: z.null().optional(),
    _idempotencyKey: z.string().optional(),
    batchSize: batchSizeSchema,
  })
  .strict()

/**
 * Legacy/manual per-tenant scoped payload `{ scope: { organizationId, tenantId }, batchSize? }`.
 * Rejects partial scopes (missing `organizationId` or `tenantId`) and non-UUID identifiers.
 */
export const formsRetentionScopedPayloadSchema = z
  .object({
    scope: formsRetentionScopeSchema,
    batchSize: batchSizeSchema,
    tenantId: z.string().nullable().optional(),
    organizationId: z.string().nullable().optional(),
    _idempotencyKey: z.string().optional(),
  })
  .strict()

export const formsRetentionPurgePayloadSchema = z.union([
  formsRetentionSystemPayloadSchema,
  formsRetentionScopedPayloadSchema,
])

export type FormsRetentionScope = z.infer<typeof formsRetentionScopeSchema>
export type FormsRetentionSystemPayload = z.infer<typeof formsRetentionSystemPayloadSchema>
export type FormsRetentionScopedPayload = z.infer<typeof formsRetentionScopedPayloadSchema>
export type FormsRetentionPurgePayload = z.infer<typeof formsRetentionPurgePayloadSchema>

export type ParsedFormsRetentionPurgePayload =
  | { kind: 'system'; batchSize?: number }
  | { kind: 'scoped'; scope: FormsRetentionScope; batchSize?: number }

export function parseFormsRetentionPurgePayload(
  payload: unknown,
): ParsedFormsRetentionPurgePayload {
  const parsed = formsRetentionPurgePayloadSchema.parse(payload)
  if ('scope' in parsed) {
    return {
      kind: 'scoped',
      scope: {
        organizationId: parsed.scope.organizationId,
        tenantId: parsed.scope.tenantId,
      },
      ...(parsed.batchSize !== undefined ? { batchSize: clampSubmissionBatchSize(parsed.batchSize) } : {}),
    }
  }
  return {
    kind: 'system',
    ...(parsed.batchSize !== undefined ? { batchSize: clampSubmissionBatchSize(parsed.batchSize) } : {}),
  }
}

export function clampSubmissionBatchSize(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return DEFAULT_FORMS_SUBMISSION_BATCH_SIZE
  const normalized = Math.floor(value)
  if (normalized < 1) return 1
  if (normalized > MAX_SUBMISSION_BATCH_SIZE) return MAX_SUBMISSION_BATCH_SIZE
  return normalized
}

export function readFormsSubmissionRetentionEnabled(
  options?: { env?: RetentionEnv },
): boolean {
  const envSource = options?.env ?? (typeof process !== 'undefined' ? process.env : {})
  return parseBooleanWithDefault(envSource[FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR], true)
}

export function readFormsAccessAuditRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR,
    DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export type RetentionSubmissionFacts = {
  /** When the submission was finalised. `null` for drafts / reopened. */
  submittedAt: Date | null
  /** Last write timestamp — the fallback age anchor for non-submitted rows. */
  updatedAt: Date
  /** Legacy sensitive-only or full anonymization timestamp. */
  anonymizedAt: Date | null
  /** Full-erasure write-barrier timestamp (`forms_form_submission.erased_at`). */
  erasedAt?: Date | null
}

export type RetentionDecisionInput = {
  submission: RetentionSubmissionFacts
  /** Form retention window in days; `null`/`<=0` => keep forever. */
  retentionDays: number | null | undefined
  /** Evaluation clock. */
  now: Date
}

export type RetentionDecision = {
  eligible: boolean
  /** Stable reason code — handy for structured (PII-free) logs and tests. */
  reason:
    | 'no_retention_policy'
    | 'already_erased'
    | 'within_window'
    | 'expired'
  /** The age-anchor timestamp the decision used. */
  referenceAt: Date
}

/**
 * Pure, I/O-free eligibility decision shared by the worker and unit tests.
 *
 * Rules:
 *  - `retentionDays == null` or `<= 0` => keep forever => never eligible.
 *  - `erasedAt != null` => already fully erased => never eligible (idempotent).
 *  - A submission previously anonymized only in `sensitive` mode (`anonymizedAt != null`,
 *    `erasedAt == null`) remains eligible once past the form's retention window so
 *    non-sensitive answers and `change_summary` are fully erased.
 *  - Age is measured from `submittedAt`, falling back to `updatedAt` for drafts/reopened rows.
 */
export function decideRetention(input: RetentionDecisionInput): RetentionDecision {
  const { submission, retentionDays, now } = input
  const referenceAt = submission.submittedAt ?? submission.updatedAt

  if (retentionDays == null || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { eligible: false, reason: 'no_retention_policy', referenceAt }
  }

  if (submission.erasedAt) {
    return { eligible: false, reason: 'already_erased', referenceAt }
  }

  const cutoff = now.getTime() - retentionDays * DAY_MS
  if (referenceAt.getTime() < cutoff) {
    return { eligible: true, reason: 'expired', referenceAt }
  }
  return { eligible: false, reason: 'within_window', referenceAt }
}

export function formsRetentionPurgeCoalesceKey(
  payload: FormsRetentionPurgePayload | null | undefined,
): string | null {
  if (!payload || typeof payload !== 'object') return null
  const parsed = formsRetentionPurgePayloadSchema.safeParse(payload)
  if (!parsed.success) return null
  if ('scope' in parsed.data) {
    return retentionContinuationCoalesceKey(
      FORMS_RETENTION_PURGE_QUEUE,
      `${parsed.data.scope.tenantId}:${parsed.data.scope.organizationId}`,
    )
  }
  return retentionContinuationCoalesceKey(FORMS_RETENTION_PURGE_QUEUE)
}

type FormsRetentionPurgeContinuationProducer = Pick<Queue<FormsRetentionPurgePayload>, 'name' | 'enqueue'>

let continuationQueue: FormsRetentionPurgeContinuationProducer | null = null

export function getFormsRetentionPurgeContinuationQueue(): FormsRetentionPurgeContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<FormsRetentionPurgePayload>(
    FORMS_RETENTION_PURGE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: formsRetentionPurgeCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetFormsRetentionPurgeContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Lists distinct `(tenantId, organizationId)` scopes that have at least one form
 * with `retention_days > 0` (soft-deleted forms included).
 */
export async function listRetentionEnabledFormScopes(
  em: EntityManager,
): Promise<FormsRetentionScope[]> {
  const rows = (await em.execute(
    `select distinct "tenant_id" as "tenantId", "organization_id" as "organizationId"
     from "forms_form"
     where "retention_days" > 0
     order by "tenant_id" asc, "organization_id" asc`,
    [],
    'all',
  )) as Array<Record<string, unknown>>

  const scopes: FormsRetentionScope[] = []
  for (const row of rows ?? []) {
    const tenantId = typeof row.tenantId === 'string'
      ? row.tenantId
      : typeof row.tenant_id === 'string'
        ? row.tenant_id
        : null
    const organizationId = typeof row.organizationId === 'string'
      ? row.organizationId
      : typeof row.organization_id === 'string'
        ? row.organization_id
        : null
    if (tenantId && organizationId) {
      scopes.push({ tenantId, organizationId })
    }
  }
  return scopes
}

export async function deleteFormsAccessAuditBatch(
  em: EntityManager,
  options: { cutoff: Date; batchSize: number },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from "forms_form_access_audit"
     where "id" in (
       select "id" from "forms_form_access_audit"
       where "accessed_at" < ?
       limit ?
     )
       and "accessed_at" < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneFormsAccessAuditOptions {
  em: EntityManager
  now?: Date
  batchSize?: number
  budgetMs?: number
  budget?: RetentionBudget
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<FormsRetentionPurgePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export async function pruneFormsAccessAudit(
  options: PruneFormsAccessAuditOptions,
): Promise<PruneInBatchesResult> {
  const activeLogger = options.logger ?? logger
  const windowDays = readFormsAccessAuditRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: {} as FormsRetentionPurgePayload,
        coalesceKey: retentionContinuationCoalesceKey(FORMS_RETENTION_PURGE_QUEUE),
      }
    : undefined

  return pruneInBatches({
    moduleId: FORMS_MODULE_ID,
    table: FORMS_ACCESS_AUDIT_TABLE,
    action: 'delete',
    em: options.em,
    windowDays,
    now: options.now,
    batchSize: options.batchSize ?? DEFAULT_FORMS_ACCESS_AUDIT_BATCH_SIZE,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    budget: options.budget,
    maxBatches: options.maxBatches,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    runBatch: async ({ em: txEm, batchSize, cutoff }) => {
      if (!cutoff) return 0
      return deleteFormsAccessAuditBatch(txEm, { cutoff, batchSize })
    },
  })
}

export interface OptionalFormsAttachmentDeleter {
  deleteByIds?: (
    scope: { tenantId: string; organizationId?: string | null },
    ids: string[],
  ) => Promise<unknown>
}

export interface PruneFormsSubmissionsForScopeOptions {
  em: EntityManager
  anonymizeService: Pick<AnonymizeService, 'anonymize'>
  scope: FormsRetentionScope
  now?: Date
  batchSize?: number
  budget?: RetentionBudget
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  logger?: RetentionPruneLogger
  attachmentService?: OptionalFormsAttachmentDeleter | null
  emitAnonymized?: (
    payload: { submissionId: string },
    scope: FormsRetentionScope,
  ) => Promise<void>
}

export interface PruneFormsSubmissionsScopeResult {
  scope: FormsRetentionScope
  formsWithRetention: number
  scanned: number
  purged: number
  revisionsAnonymized: number
  failed: number
  batches: number
  budgetExhausted: boolean
  maxBatchesReached: boolean
  hasMore: boolean
}

export async function pruneFormsSubmissionsForScope(
  options: PruneFormsSubmissionsForScopeOptions,
): Promise<PruneFormsSubmissionsScopeResult> {
  const scope = formsRetentionScopeSchema.parse(options.scope)
  const activeLogger = options.logger ?? logger
  const clock = options.clock ?? (() => Date.now())
  const now = options.now ?? new Date()
  const batchSize = clampSubmissionBatchSize(options.batchSize)
  const budget = options.budget ?? createRetentionBudget(options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS, clock)
  const emitAnonymized =
    options.emitAnonymized ??
    (async (payload: { submissionId: string }) => {
      await emitFormsEvent('forms.submission.anonymized', payload)
    })

  // Include soft-deleted forms: a deleted form with retention_days > 0 still
  // requires erasing its expired submissions.
  const forms = await options.em.find(Form, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    retentionDays: { $gt: 0 },
  })
  const retentionByFormId = new Map<string, number>()
  for (const form of forms) {
    if (form.retentionDays != null && Number.isFinite(form.retentionDays) && form.retentionDays > 0) {
      retentionByFormId.set(form.id, form.retentionDays)
    }
  }
  if (retentionByFormId.size === 0) {
    return {
      scope,
      formsWithRetention: 0,
      scanned: 0,
      purged: 0,
      revisionsAnonymized: 0,
      failed: 0,
      batches: 0,
      budgetExhausted: budget.isExhausted(),
      maxBatchesReached: false,
      hasMore: false,
    }
  }

  const versions = await options.em.find(FormVersion, {
    formId: { $in: Array.from(retentionByFormId.keys()) },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  const formIdByVersionId = new Map<string, string>()
  for (const version of versions) {
    formIdByVersionId.set(version.id, version.formId)
  }
  const versionIds = Array.from(formIdByVersionId.keys())
  if (versionIds.length === 0) {
    return {
      scope,
      formsWithRetention: retentionByFormId.size,
      scanned: 0,
      purged: 0,
      revisionsAnonymized: 0,
      failed: 0,
      batches: 0,
      budgetExhausted: budget.isExhausted(),
      maxBatchesReached: false,
      hasMore: false,
    }
  }

  let revisionsAnonymized = 0
  let failed = 0

  const batchResult = await pruneInBatches<EntityManager, string, FormsRetentionPurgePayload>({
    moduleId: FORMS_MODULE_ID,
    table: FORMS_SUBMISSION_TABLE,
    action: 'clear',
    em: options.em,
    transactional: false,
    now,
    batchSize,
    budget,
    maxBatches: options.maxBatches,
    clock,
    logger: activeLogger,
    logReport: false,
    runBatch: async ({ em: batchEm, batchSize: pageLimit, cursor }) => {
      // Include soft-deleted submissions and previously sensitive-only anonymized
      // submissions (`erasedAt: null`); already fully erased rows are excluded.
      const where: FilterQuery<FormSubmission> = {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        formVersionId: { $in: versionIds },
        erasedAt: null,
      }
      if (cursor) {
        where.id = { $gt: cursor }
      }
      const submissions = await batchEm.find(FormSubmission, where, {
        orderBy: { id: 'asc' },
        limit: pageLimit,
      })
      if (submissions.length === 0) {
        return { affected: 0, scanned: 0, hasMore: false, nextCursor: null }
      }

      let pageScanned = 0
      let pageAffected = 0
      let lastProcessedId: string | null = null
      let stoppedForBudget = false

      for (const submission of submissions) {
        if (pageScanned > 0 && budget.isExhausted()) {
          stoppedForBudget = true
          break
        }
        pageScanned += 1
        lastProcessedId = submission.id

        const formId = formIdByVersionId.get(submission.formVersionId)
        const retentionDays = formId ? retentionByFormId.get(formId) ?? null : null
        const decision = decideRetention({
          submission: {
            submittedAt: submission.submittedAt ?? null,
            updatedAt: submission.updatedAt,
            anonymizedAt: submission.anonymizedAt ?? null,
            erasedAt: submission.erasedAt ?? null,
          },
          retentionDays,
          now,
        })
        if (!decision.eligible) continue

        let result: Awaited<ReturnType<AnonymizeService['anonymize']>>
        try {
          result = await options.anonymizeService.anonymize(
            submission.id,
            {
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
            },
            { mode: 'erasure' },
          )
        } catch (error) {
          failed += 1
          const code = isAnonymizeServiceError(error) ? error.code : 'UNKNOWN_ERROR'
          activeLogger.error('Failed to erase expired form submission; skipping row', {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            submissionId: submission.id,
            code,
            err: error,
          })
          reportTelemetryError(error, {
            module: FORMS_MODULE_ID,
            code: 'forms.retention_submission_erasure_failed',
            attributes: {
              errorCode: code,
            },
          })
          continue
        }

        pageAffected += 1
        revisionsAnonymized += result.revisionsAnonymized

        if (result.filesToDelete?.length && options.attachmentService?.deleteByIds) {
          try {
            await options.attachmentService.deleteByIds(
              { tenantId: scope.tenantId, organizationId: scope.organizationId },
              result.filesToDelete,
            )
          } catch (error) {
            activeLogger.warn('Failed to delete external attachments for erased form submission', {
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              submissionId: submission.id,
              err: error,
            })
            reportTelemetryError(error, {
              module: FORMS_MODULE_ID,
              code: 'forms.retention_external_attachment_delete_failed',
            })
          }
        }

        try {
          await emitAnonymized({ submissionId: submission.id }, scope)
        } catch (error) {
          activeLogger.warn('Failed to emit forms.submission.anonymized after retention erasure', {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            submissionId: submission.id,
            err: error,
          })
          reportTelemetryError(error, {
            module: FORMS_MODULE_ID,
            code: 'forms.retention_event_emit_failed',
          })
        }
      }

      const hasMore = stoppedForBudget || submissions.length >= pageLimit
      return {
        affected: pageAffected,
        scanned: pageScanned,
        hasMore,
        nextCursor: hasMore ? (lastProcessedId ?? submissions[submissions.length - 1]?.id ?? null) : null,
      }
    },
  })

  return {
    scope,
    formsWithRetention: retentionByFormId.size,
    scanned: batchResult.scanned,
    purged: batchResult.affected,
    revisionsAnonymized,
    failed,
    batches: batchResult.batches,
    budgetExhausted: batchResult.budgetExhausted,
    maxBatchesReached: batchResult.maxBatchesReached,
    hasMore: batchResult.hasMore,
  }
}

export interface RunFormsRetentionPurgeOptions {
  em: EntityManager
  anonymizeService: Pick<AnonymizeService, 'anonymize'>
  /** Supply for legacy/manual scoped runs; omit for installation-wide system tick. */
  scope?: FormsRetentionScope
  now?: Date
  batchSize?: number
  accessAuditBatchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<FormsRetentionPurgePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
  attachmentService?: OptionalFormsAttachmentDeleter | null
  emitAnonymized?: (
    payload: { submissionId: string },
    scope: FormsRetentionScope,
  ) => Promise<void>
}

export interface RunFormsRetentionPurgeResult {
  kind: 'system' | 'scoped'
  submissionsDisabled: boolean
  scopesProcessed: number
  scanned: number
  purged: number
  revisionsAnonymized: number
  failed: number
  batches: number
  scopeErrors: Array<{ scope: FormsRetentionScope; error: unknown }>
  accessAudit: PruneInBatchesResult | null
  hasMore: boolean
  continuationQueued: boolean
  durationMs: number
}

export async function runFormsRetentionPurge(
  options: RunFormsRetentionPurgeOptions,
): Promise<RunFormsRetentionPurgeResult> {
  const clock = options.clock ?? (() => Date.now())
  const startedAtMs = clock()
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const logReport = options.logReport ?? true
  const budget = createRetentionBudget(options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS, clock)
  const scope = options.scope ? formsRetentionScopeSchema.parse(options.scope) : undefined
  const kind: 'system' | 'scoped' = scope ? 'scoped' : 'system'
  const submissionRetentionEnabled = readFormsSubmissionRetentionEnabled({ env: options.env })

  let scopesProcessed = 0
  let scanned = 0
  let purged = 0
  let revisionsAnonymized = 0
  let failed = 0
  let batches = 0
  let submissionsHasMore = false
  const scopeErrors: Array<{ scope: FormsRetentionScope; error: unknown }> = []

  if (submissionRetentionEnabled) {
    const targetScopes = scope
      ? [scope]
      : await listRetentionEnabledFormScopes(options.em)

    for (const targetScope of targetScopes) {
      if (budget.isExhausted()) {
        submissionsHasMore = true
        break
      }
      try {
        const scopeResult = await pruneFormsSubmissionsForScope({
          em: options.em,
          anonymizeService: options.anonymizeService,
          scope: targetScope,
          now,
          batchSize: options.batchSize,
          budget,
          maxBatches: options.maxBatches,
          clock,
          logger: activeLogger,
          attachmentService: options.attachmentService,
          emitAnonymized: options.emitAnonymized,
        })
        scopesProcessed += 1
        scanned += scopeResult.scanned
        purged += scopeResult.purged
        revisionsAnonymized += scopeResult.revisionsAnonymized
        failed += scopeResult.failed
        batches += scopeResult.batches
        if (scopeResult.hasMore) {
          submissionsHasMore = true
          if (budget.isExhausted()) break
        }
      } catch (error) {
        scopeErrors.push({ scope: targetScope, error })
        activeLogger.error('Forms retention purge failed for scope; continuing', {
          tenantId: targetScope.tenantId,
          organizationId: targetScope.organizationId,
          err: error,
        })
        reportTelemetryError(error, {
          module: FORMS_MODULE_ID,
          code: 'forms.retention_scope_failed',
        })
      }
    }
  }

  let accessAudit: PruneInBatchesResult | null = null
  if (kind === 'system') {
    accessAudit = await pruneFormsAccessAudit({
      em: options.em,
      now,
      batchSize: options.accessAuditBatchSize,
      budget,
      maxBatches: options.maxBatches,
      clock,
      env: options.env,
      continuationQueue: null,
      logger: activeLogger,
      logReport: false,
    })
  }

  const hasMore = submissionsHasMore || Boolean(accessAudit?.hasMore)
  let continuationQueued = false
  if (hasMore && options.continuationQueue) {
    const continuationPayload: FormsRetentionPurgePayload = scope
      ? {
          scope,
          ...(options.batchSize !== undefined
            ? { batchSize: clampSubmissionBatchSize(options.batchSize) }
            : {}),
        }
      : {}
    const coalesceKey = scope
      ? retentionContinuationCoalesceKey(
          FORMS_RETENTION_PURGE_QUEUE,
          `${scope.tenantId}:${scope.organizationId}`,
        )
      : retentionContinuationCoalesceKey(FORMS_RETENTION_PURGE_QUEUE)
    try {
      continuationQueued = await enqueueRetentionContinuation({
        queue: options.continuationQueue,
        payload: continuationPayload,
        coalesceKey,
      })
    } catch (error) {
      activeLogger.error('Failed to enqueue operational retention continuation', {
        moduleId: FORMS_MODULE_ID,
        err: error,
      })
      reportTelemetryError(error, {
        module: FORMS_MODULE_ID,
        code: 'retention.continuation_enqueue_failed',
      })
    }
  }

  if (accessAudit && accessAudit.hasMore && continuationQueued) {
    accessAudit.continuationQueued = true
  }

  const durationMs = Math.max(0, clock() - startedAtMs)

  if (logReport) {
    activeLogger.info('Operational retention prune completed', {
      moduleId: FORMS_MODULE_ID,
      table: FORMS_SUBMISSION_TABLE,
      action: 'clear',
      kind,
      disabled: !submissionRetentionEnabled,
      scopesProcessed,
      affected: purged,
      scanned,
      revisionsAnonymized,
      failed,
      batches,
      durationMs,
      budgetExhausted: budget.isExhausted(),
      continuationQueued,
    })
    if (accessAudit) {
      activeLogger.info('Operational retention prune completed', {
        moduleId: FORMS_MODULE_ID,
        table: accessAudit.table,
        action: accessAudit.action,
        windowDays: accessAudit.windowDays,
        cutoff: accessAudit.cutoff ? accessAudit.cutoff.toISOString() : null,
        disabled: accessAudit.disabled,
        affected: accessAudit.affected,
        scanned: accessAudit.scanned,
        batches: accessAudit.batches,
        durationMs: accessAudit.durationMs,
        budgetExhausted: accessAudit.budgetExhausted,
        maxBatchesReached: accessAudit.maxBatchesReached,
        continuationQueued: accessAudit.continuationQueued,
      })
    }
  }

  return {
    kind,
    submissionsDisabled: !submissionRetentionEnabled,
    scopesProcessed,
    scanned,
    purged,
    revisionsAnonymized,
    failed,
    batches,
    scopeErrors,
    accessAudit,
    hasMore,
    continuationQueued,
    durationMs,
  }
}

export async function registerFormsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: FORMS_MODULE_ID,
      queue: FORMS_RETENTION_PURGE_QUEUE,
      key: FORMS_RETENTION_SCHEDULE_KEY,
      name: 'Forms operational retention purge',
      description:
        'Erases expired form submissions past their form retention window and prunes aged form access-audit rows on an installation-wide daily schedule.',
      targetPayload: {},
    },
    options,
  )
}

/** Uniform module-level alias for `configs.register-retention-schedules`. */
export const registerRetentionSchedules = registerFormsRetentionSchedule

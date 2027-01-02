import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AgentRun, AgentRunReview, type AgentRunReviewDisposition } from '../data/entities'
import { RUN_REVIEW_NOTE_MAX_LENGTH, runReviewDispositionSchema } from '../data/validators'
import { emitAgentOrchestratorEvent } from '../events'
import { invalidateAgentRunCache } from '../lib/crudCache'
import { AGENT_CORRELATION_KEY, RUN_CORRELATION_KEY } from '../lib/identity/runActionCorrelation'
import { displayNameOf, loadUserDisplayNames, resolveUserDisplayNameAccess } from '../lib/identity/userDisplayNames'

const RUN_RESOURCE_KIND = 'agent_orchestrator.run'
const RUN_RESOURCE_KIND_GUARD = 'agent_orchestrator:agent_run'
const REVIEW_RESOURCE_KIND = 'agent_orchestrator.run_review'

const acknowledgeRunReviewCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  agentRunId: z.string().uuid(),
  userId: z.string().uuid(),
  disposition: runReviewDispositionSchema.default('acknowledged'),
  note: z
    .string()
    .trim()
    .max(RUN_REVIEW_NOTE_MAX_LENGTH)
    .nullable()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : null)),
})

export type AcknowledgeRunReviewCommandInput = z.infer<typeof acknowledgeRunReviewCommandSchema>

export type RunReviewRecordView = {
  id: string
  agentRunId: string
  disposition: AgentRunReviewDisposition
  note: string | null
  reviewedByUserId: string
  reviewedByName: string | null
  reviewedAt: string
}

export type AcknowledgeRunReviewCommandResult = {
  review: RunReviewRecordView
  created: boolean
}

type ReviewAuditMetadata = {
  agentId: string
  review: RunReviewRecordView
}

const reviewAuditMetadata = new WeakMap<AcknowledgeRunReviewCommandResult, ReviewAuditMetadata>()

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as { code?: unknown; constraint?: unknown; cause?: unknown }
  if (record.code === '23505') return true
  if (record.constraint === 'agent_run_reviews_run_uq') return true
  if (record.cause && record.cause !== err) return isUniqueConstraintError(record.cause)
  return false
}

async function toReviewView(
  container: AwilixContainer,
  auth: AuthContext | undefined,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  review: AgentRunReview,
): Promise<RunReviewRecordView> {
  const displayNameAccess = auth
    ? await resolveUserDisplayNameAccess(container, auth, scope)
    : { includeUsers: false, includeApiKeys: false }
  const userNames =
    displayNameAccess.includeUsers || displayNameAccess.includeApiKeys
      ? await loadUserDisplayNames(em, scope, [review.reviewedBy], displayNameAccess)
      : {}
  return {
    id: review.id,
    agentRunId: review.agentRunId,
    disposition: review.disposition,
    note: review.note ?? null,
    reviewedByUserId: review.reviewedBy,
    reviewedByName: displayNameOf(userNames, review.reviewedBy),
    reviewedAt: review.reviewedAt instanceof Date ? review.reviewedAt.toISOString() : String(review.reviewedAt),
  }
}

export const acknowledgeRunReviewCommand: CommandHandler<
  AcknowledgeRunReviewCommandInput,
  AcknowledgeRunReviewCommandResult
> = {
  id: 'agent_orchestrator.runs.acknowledgeReview',
  async buildLog({ input, result }) {
    if (!result.created) return { skipLog: true }
    const meta = reviewAuditMetadata.get(result)
    const { translate } = await resolveTranslations()
    const correlation: Record<string, string> = {
      [RUN_CORRELATION_KEY]: input.agentRunId,
    }
    if (meta?.agentId) correlation[AGENT_CORRELATION_KEY] = meta.agentId
    return {
      actionLabel: translate('agent_orchestrator.audit.runs.acknowledgeReview', 'Acknowledge run review'),
      replayable: false,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      actorUserId: input.userId,
      resourceKind: REVIEW_RESOURCE_KIND,
      resourceId: result.review.id,
      relatedResourceKind: RUN_RESOURCE_KIND,
      relatedResourceId: result.review.agentRunId,
      snapshotAfter: {
        id: result.review.id,
        agentRunId: result.review.agentRunId,
        disposition: result.review.disposition,
        reviewedByUserId: result.review.reviewedByUserId,
        reviewedAt: result.review.reviewedAt,
      },
      context: {
        disposition: result.review.disposition,
        correlation,
      },
    }
  },
  async execute(rawInput, ctx) {
    const input = acknowledgeRunReviewCommandSchema.parse(rawInput)
    const container = ctx.container
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

    const guardResult = await runRouteMutationGuards({
      container,
      req: ctx.request ?? { method: 'POST', headers: new Headers() },
      auth: {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
        featurePrincipalId: ctx.auth?.sub,
      },
      input: {
        resourceKind: RUN_RESOURCE_KIND_GUARD,
        resourceId: input.agentRunId,
        operation: 'update',
      },
    })
    if (!guardResult.ok) {
      throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
    }

    // Fork isolates this command's transaction and identity map from the root EM.
    const em = (container.resolve('em') as EntityManager).fork()
    const run = await em.findOne(AgentRun, {
      id: input.agentRunId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      deletedAt: null,
    })
    if (!run) {
      enforceRecordGoneIsConflict({
        resourceKind: RUN_RESOURCE_KIND,
        resourceId: input.agentRunId,
        request: ctx.request ?? null,
      })
      throw new CrudHttpError(404, {
        error: (await resolveTranslations()).translate('agent_orchestrator.trace.compare.notFoundError'),
      })
    }

    if (run.status === 'running' || run.status === 'waiting_external') {
      throw new CrudHttpError(409, {
        error: (await resolveTranslations()).translate('agent_orchestrator.errors.run_still_running'),
        code: 'run_still_running',
      })
    }

    const existing = await findOneWithDecryption(
      em,
      AgentRunReview,
      { agentRunId: run.id, tenantId: input.tenantId, organizationId: input.organizationId },
      undefined,
      scope,
    )
    if (existing) {
      if (existing.disposition === input.disposition && (existing.note ?? null) === (input.note ?? null)) {
        return {
          review: await toReviewView(container, ctx.auth, em, scope, existing),
          created: false,
        }
      }
      throw new CrudHttpError(409, {
        error: (await resolveTranslations()).translate('agent_orchestrator.traces.detail.review.flash.conflict'),
        code: 'run_already_reviewed',
      })
    }

    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: RUN_RESOURCE_KIND,
      resourceId: run.id,
      current: run.updatedAt,
      request: ctx.request ?? null,
    })

    const now = new Date()
    const review = em.create(AgentRunReview, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      agentRunId: run.id,
      disposition: input.disposition,
      note: input.note ?? null,
      reviewedBy: input.userId,
      reviewedAt: now,
      createdAt: now,
    })
    em.persist(review)

    try {
      await em.flush()
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        // Fresh fork after aborted insert so we can read the winning row cleanly.
        const retryEm = (container.resolve('em') as EntityManager).fork()
        const winner = await findOneWithDecryption(
          retryEm,
          AgentRunReview,
          { agentRunId: run.id, tenantId: input.tenantId, organizationId: input.organizationId },
          undefined,
          scope,
        )
        if (winner && winner.disposition === input.disposition && (winner.note ?? null) === (input.note ?? null)) {
          return {
            review: await toReviewView(container, ctx.auth, retryEm, scope, winner),
            created: false,
          }
        }
        throw new CrudHttpError(409, {
          error: (await resolveTranslations()).translate('agent_orchestrator.traces.detail.review.flash.conflict'),
          code: 'run_already_reviewed',
        })
      }
      throw err
    }

    await guardResult.runAfterSuccess(run.id)

    await invalidateAgentRunCache(
      container,
      { id: run.id, tenantId: run.tenantId, organizationId: run.organizationId },
      'agent_orchestrator.runs.acknowledgeReview',
    )

    const reviewView = await toReviewView(container, ctx.auth, em, scope, review)
    const commandResult: AcknowledgeRunReviewCommandResult = {
      review: reviewView,
      created: true,
    }
    reviewAuditMetadata.set(commandResult, {
      agentId: run.agentId,
      review: reviewView,
    })

    await emitAgentOrchestratorEvent(
      'agent_orchestrator.run.review_acknowledged',
      {
        id: review.id,
        agentRunId: run.id,
        agentId: run.agentId,
        disposition: review.disposition,
        reviewedByUserId: review.reviewedBy,
        reviewedAt: reviewView.reviewedAt,
        tenantId: run.tenantId,
        organizationId: run.organizationId,
      },
      {
        persistent: true,
        tenantId: run.tenantId,
        organizationId: run.organizationId,
      },
    )

    return commandResult
  },
}

registerCommand(acknowledgeRunReviewCommand)

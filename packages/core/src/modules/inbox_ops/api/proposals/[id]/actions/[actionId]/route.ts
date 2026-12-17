import { NextResponse } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { actionEditSchema, validateActionPayloadForType } from '../../../../../data/validators'
import { emitInboxOpsEvent } from '../../../../../events'
import { resolveCache, invalidateCountsCache } from '../../../../../lib/cache'
import {
  resolveRequestContext,
  resolveActionAndProposal,
  handleRouteError,
  isErrorResponse,
} from '../../../../routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'action-edit' })

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json()
    const parsed = actionEditSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid payload', details: parsed.error.issues }, { status: 400 })
    }

    const ctx = await resolveRequestContext(req)
    const result = await ctx.em.transactional(async (em) => {
      const resolved = await resolveActionAndProposal(new URL(req.url), { ...ctx, em }, LockMode.PESSIMISTIC_WRITE)
      if (isErrorResponse(resolved)) return resolved

      const { action } = resolved
      if (action.status !== 'pending' && action.status !== 'failed') {
        return NextResponse.json({ error: 'Action already processed' }, { status: 409 })
      }

      // Optimistic lock: refuse a stale overwrite when two tabs edit the same action
      // payload. Strictly additive — a no-op without the expected-version header.
      try {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'inbox_ops.action',
          resourceId: action.id,
          current: action.updatedAt ?? null,
          request: req,
        })
      } catch (err) {
        if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
        throw err
      }

<<<<<<< HEAD
    // Optimistic lock: refuse a stale overwrite when two tabs edit the same action
    // payload. Strictly additive — a no-op without the expected-version header.
    try {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'inbox_ops.action',
        resourceId: action.id,
        current: action.updatedAt ?? null,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }

    const mergedPayload = { ...action.payload as Record<string, unknown>, ...parsed.data.payload }
    const { getInboxAction } = await import('@/.mercato/generated/inbox-actions.generated')
    const definition = getInboxAction(action.actionType)
    const payloadValidation = validateActionPayloadForType(
      action.actionType,
      mergedPayload,
      definition?.payloadSchema,
    )
    if (!payloadValidation.success) {
      return NextResponse.json({ error: payloadValidation.error }, { status: 400 })
    }

    const guardResult = await validateCrudMutationGuard(ctx.container, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      resourceKind: 'inbox_ops:inbox_proposal_action',
      resourceId: action.id,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: parsed.data,
    })
    if (guardResult && !guardResult.ok) {
      return NextResponse.json(guardResult.body, { status: guardResult.status })
    }
=======
      let mergedPayload = { ...action.payload as Record<string, unknown>, ...parsed.data.payload }
      const { getInboxAction } = await import('@/.mercato/generated/inbox-actions.generated')
      const definition = getInboxAction(action.actionType)
      const validatePayload = (payload: Record<string, unknown>) => {
        const validation = validateActionPayloadForType(action.actionType, payload, definition?.payloadSchema)
        return validation.success ? null : NextResponse.json({ error: validation.error }, { status: 400 })
      }
      let payloadError = validatePayload(mergedPayload)
      if (payloadError) return payloadError
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))

      const guardResult = await runRouteMutationGuards({
        container: ctx.container,
        req,
        auth: {
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          userId: ctx.userId,
        },
        input: {
          resourceKind: 'inbox_ops:inbox_proposal_action',
          resourceId: action.id,
          operation: 'update',
          mutationPayload: parsed.data,
        },
      })
      if (!guardResult.ok) {
        return guardResult.response
      }
      if (guardResult.modifiedPayload) {
        const updated = actionEditSchema.safeParse(guardResult.modifiedPayload)
        if (!updated.success) return invalidPayloadResponse(updated.error)
        mergedPayload = { ...action.payload as Record<string, unknown>, ...updated.data.payload }
        payloadError = validatePayload(mergedPayload)
        if (payloadError) return payloadError
      }

      action.payload = mergedPayload
      await em.flush()
      return { action, guardResult }
    })
    if (result instanceof Response) return result
    const { action, guardResult } = result

    if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(ctx.container, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        resourceKind: 'inbox_ops:inbox_proposal_action',
        resourceId: action.id,
        operation: 'update',
        requestMethod: req.method,
        requestHeaders: req.headers,
        metadata: guardResult.metadata ?? null,
      })
    }

    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateCountsCache(cache, ctx.tenantId))

    try {
      await emitInboxOpsEvent('inbox_ops.action.edited', {
        actionId: action.id,
        proposalId: action.proposalId,
        actionType: action.actionType,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
    } catch (eventError) {
      logger.error('Failed to emit event', { err: eventError })
    }

    return NextResponse.json({ ok: true, action })
  } catch (err) {
    return handleRouteError(err, 'edit action')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Edit action',
  methods: {
    PATCH: {
      summary: 'Edit action payload before accepting',
      responses: [
        { status: 200, description: 'Action updated' },
        { status: 404, description: 'Action not found' },
        { status: 409, description: 'Action already processed or stale (optimistic-lock conflict)' },
      ],
    },
  },
}

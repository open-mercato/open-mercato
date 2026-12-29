import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { guardInboxMutation } from '../../../../../mutation'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { runWithCacheTenant } from '@open-mercato/cache'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxProposal, InboxProposalAction } from '../../../../../../data/entities'
import { executeAction } from '../../../../../../lib/executionEngine'
import { resolveCache, invalidateCountsCache } from '../../../../../../lib/cache'
import {
  resolveRequestContext,
  resolveActionAndProposal,
  resolveCrossModuleEntities,
  toExecutionContext,
  handleRouteError,
  isErrorResponse,
} from '../../../../../routeHelpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const resolved = await resolveActionAndProposal(new URL(req.url), ctx)
    if (isErrorResponse(resolved)) return resolved

    const guard = await guardInboxMutation(req, ctx, 'inbox_proposal_action', resolved.action.id)
    if (!guard.ok) return guard.response
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: 'inbox_ops.action', resourceId: resolved.action.id,
      current: resolved.action.updatedAt ?? null, request: req,
    })
    const entities = resolveCrossModuleEntities(ctx.container)
    const result = await executeAction(resolved.action, toExecutionContext(ctx, entities))

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || 'Failed to execute action' },
        { status: result.statusCode || 400 },
      )
    }

    await guard.runAfterSuccess()
    const freshAction = await findOneWithDecryption(
      ctx.em,
      InboxProposalAction,
      { id: resolved.action.id, ...ctx.scope, deletedAt: null },
      { refresh: true },
      ctx.scope,
    )

    const freshProposal = await findOneWithDecryption(
      ctx.em,
      InboxProposal,
      { id: resolved.proposal.id, ...ctx.scope, deletedAt: null },
      { refresh: true },
      ctx.scope,
    )

    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateCountsCache(cache, ctx.tenantId))

    const response = NextResponse.json({
      ok: true,
      ...(result.warning && { warning: result.warning }),
      action: freshAction ? {
        id: freshAction.id,
        status: freshAction.status,
        createdEntityId: freshAction.createdEntityId,
        createdEntityType: freshAction.createdEntityType,
        ...(freshAction.executionError && { executionError: freshAction.executionError }),
        executedAt: freshAction.executedAt,
        executedByUserId: freshAction.executedByUserId,
      } : null,
      proposal: freshProposal ? {
        id: freshProposal.id,
        status: freshProposal.status,
      } : null,
    })

    const operationLogEntry = result.operationLogEntry
    if (operationLogEntry?.undoToken && operationLogEntry.id && operationLogEntry.commandId) {
      const executedAt = operationLogEntry.createdAt instanceof Date
        ? operationLogEntry.createdAt.toISOString()
        : typeof operationLogEntry.createdAt === 'string' && operationLogEntry.createdAt.trim().length > 0
          ? operationLogEntry.createdAt
          : new Date().toISOString()

      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: operationLogEntry.id,
          undoToken: operationLogEntry.undoToken,
          commandId: operationLogEntry.commandId,
          actionLabel: operationLogEntry.actionLabel ?? null,
          resourceKind: operationLogEntry.resourceKind ?? null,
          resourceId: operationLogEntry.resourceId ?? null,
          executedAt,
        }),
      )
    }

    return response
  } catch (err) {
    return handleRouteError(err, 'execute action')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Accept action',
  methods: {
    POST: {
      summary: 'Accept and execute a proposal action',
      description: 'Executes the action and creates the entity in the target module. Returns 409 if already processed.',
      responses: [
        { status: 200, description: 'Action executed successfully' },
        { status: 403, description: 'Insufficient permissions in target module' },
        { status: 404, description: 'Action not found' },
        { status: 409, description: 'Action already processed' },
      ],
    },
  },
}

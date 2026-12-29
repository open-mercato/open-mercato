import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { acceptAllActions } from '../../../../lib/executionEngine'
import { resolveCache, invalidateCountsCache } from '../../../../lib/cache'
import {
  resolveRequestContext,
  resolveProposal,
  resolveCrossModuleEntities,
  toExecutionContext,
  handleRouteError,
  isErrorResponse,
} from '../../../routeHelpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const proposal = await resolveProposal(new URL(req.url), ctx)
    if (isErrorResponse(proposal)) return proposal

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId,
      },
      input: {
        resourceKind: 'inbox_ops:inbox_proposal',
        resourceId: proposal.id,
        operation: 'custom',
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    const entities = resolveCrossModuleEntities(ctx.container)
    const { results, stoppedOnFailure, untouched, skipped } = await acceptAllActions(
      proposal.id,
      toExecutionContext(ctx, entities),
    )

    const succeeded = results.filter((r) => r.success).length
    const failed = results.filter((r) => !r.success).length

    await guardResult.runAfterSuccess()

    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateCountsCache(cache, ctx.tenantId))

    return NextResponse.json({ ok: !stoppedOnFailure, succeeded, failed, untouched, skipped, stoppedOnFailure, results })
  } catch (err) {
    return handleRouteError(err, 'accept all actions')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Accept all actions',
  methods: {
    POST: {
      summary: 'Accept and execute all pending actions in a proposal',
      responses: [
        { status: 200, description: 'All actions processed' },
        { status: 404, description: 'Proposal not found' },
      ],
    },
  },
}

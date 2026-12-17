import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { runWithCacheTenant } from '@open-mercato/cache'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { categorizeProposalSchema } from '../../../../data/validators'
import { resolveCache, invalidateCountsCache } from '../../../../lib/cache'
import {
  resolveRequestContext,
  resolveProposal,
  handleRouteError,
  isErrorResponse,
} from '../../../routeHelpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.manage'] },
}

function invalidCategoryResponse(error: ZodError) {
  const issues = error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
  return NextResponse.json({ error: `Invalid category: ${issues}` }, { status: 400 })
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const proposal = await resolveProposal(new URL(req.url), ctx)
    if (isErrorResponse(proposal)) return proposal

    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const parsed = categorizeProposalSchema.safeParse(body)
    if (!parsed.success) return invalidCategoryResponse(parsed.error)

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
        operation: 'update',
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      const updated = categorizeProposalSchema.safeParse(guardResult.modifiedPayload)
      if (!updated.success) return invalidCategoryResponse(updated.error)
      parsed.data = updated.data
    }

    const previousCategory = proposal.category || null
    proposal.category = parsed.data.category
    await ctx.em.flush()

    await guardResult.runAfterSuccess()

    const cache = resolveCache(ctx.container)
    await runWithCacheTenant(ctx.tenantId, () => invalidateCountsCache(cache, ctx.tenantId))

    return NextResponse.json({
      ok: true,
      category: parsed.data.category,
      previousCategory,
    })
  } catch (err) {
    return handleRouteError(err, 'categorize proposal')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Categorize proposal',
  methods: {
    POST: {
      summary: 'Set or change the category of a proposal',
      description: 'Assigns a category to a proposal. Returns the new and previous category for undo support.',
      responses: [
        { status: 200, description: 'Category updated' },
        { status: 400, description: 'Invalid category value' },
        { status: 404, description: 'Proposal not found' },
      ],
    },
  },
}

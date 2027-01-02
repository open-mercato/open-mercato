import { NextResponse } from 'next/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ZodError } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { FilterQuery } from '@mikro-orm/postgresql'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findAndCountWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { findEntityIdsBySearchTokens, type SearchTokenDatabase } from '@open-mercato/shared/lib/search/tokenLookup'
import { resolveSearchTokenKeyDepsFromContainer } from '@open-mercato/shared/lib/search/tokenKey'
import { E } from '#generated/entities.ids.generated'
import { InboxProposal, InboxEmail, InboxProposalAction, InboxDiscrepancy, type InboxProposalCategory } from '../../data/entities'
import { proposalListQuerySchema } from '../../data/validators'
import { resolveRequestContext, UnauthorizedError } from '../routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'proposals' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.view'] },
}

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const url = new URL(req.url)
    const query = proposalListQuerySchema.parse({
      status: url.searchParams.get('status') || undefined,
      category: url.searchParams.get('category') || undefined,
      search: url.searchParams.get('search') || undefined,
      page: url.searchParams.get('page') || undefined,
      pageSize: url.searchParams.get('pageSize') || undefined,
    })

    const ctx = await resolveRequestContext(req)

    const where: FilterQuery<InboxProposal> = {
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      deletedAt: null,
      isActive: true,
    }

    if (query.status) {
      where.status = query.status
    }
    if (query.category) {
      const categories = query.category.split(',').map((c) => c.trim()).filter(Boolean) as InboxProposalCategory[]
      if (categories.length === 1) {
        where.category = categories[0]
      } else if (categories.length > 1) {
        where.category = { $in: categories }
      }
    }
    if (query.search) {
      // `summary` is covered by the inbox_ops encryption map, so an ILIKE alone
      // compares the pattern against ciphertext and matches nothing once
      // encryption is on. Union it with the token index, which stores hashes of
      // the plaintext. Issue #2990.
      const searchOr: FilterQuery<InboxProposal>[] = [
        { summary: { $ilike: `%${escapeLikePattern(query.search)}%` } },
      ]
      const tokenMatch = await findEntityIdsBySearchTokens({
        db: ctx.em.getKysely<SearchTokenDatabase>(),
        entityType: E.inbox_ops.inbox_proposal,
        query: query.search,
        fields: ['summary'],
        scope: { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
        keyDeps: resolveSearchTokenKeyDepsFromContainer(ctx.container),
      })
      if (tokenMatch.matched && tokenMatch.ids.length) {
        searchOr.push({ id: { $in: tokenMatch.ids } })
      }
      where.$or = searchOr
    }

    const offset = (query.page - 1) * query.pageSize

    const [items, total] = await findAndCountWithDecryption(
      ctx.em,
      InboxProposal,
      where,
      {
        limit: query.pageSize,
        offset,
        orderBy: { createdAt: 'DESC', id: 'DESC' },
      },
      ctx.scope,
    )

    // Enrich proposals with email, action, and discrepancy data
    const proposalIds = items.map((p) => p.id)
    const emailIds = [...new Set(items.map((p) => p.inboxEmailId).filter(Boolean))]

    const [emails, allActions, allDiscrepancies] = await Promise.all([
      emailIds.length > 0
        ? findWithDecryption(ctx.em, InboxEmail, { id: { $in: emailIds }, organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }, { fields: ['id', 'subject', 'forwardedByAddress', 'forwardedByName', 'receivedAt'] }, ctx.scope)
        : Promise.resolve([] as InboxEmail[]),
      proposalIds.length > 0
        ? findWithDecryption(ctx.em, InboxProposalAction, { proposalId: { $in: proposalIds }, organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }, { fields: ['proposalId', 'status'] }, ctx.scope)
        : Promise.resolve([] as InboxProposalAction[]),
      proposalIds.length > 0
        ? findWithDecryption(ctx.em, InboxDiscrepancy, { proposalId: { $in: proposalIds }, organizationId: ctx.organizationId, tenantId: ctx.tenantId, resolved: false, deletedAt: null }, { fields: ['proposalId'] }, ctx.scope)
        : Promise.resolve([] as InboxDiscrepancy[]),
    ])

    const emailMap = new Map(emails.map((e) => [e.id, e]))

    const counts = new Map<string, { actionCount: number; pendingActionCount: number; discrepancyCount: number }>()
    for (const id of proposalIds) counts.set(id, { actionCount: 0, pendingActionCount: 0, discrepancyCount: 0 })
    for (const action of allActions) {
      const row = counts.get(action.proposalId)
      if (!row) continue
      row.actionCount++
      if (action.status === 'pending') row.pendingActionCount++
    }
    for (const discrepancy of allDiscrepancies) {
      const row = counts.get(discrepancy.proposalId)
      if (row) row.discrepancyCount++
    }
    const enrichedItems = items.map((proposal) => {
      const email = emailMap.get(proposal.inboxEmailId)
      return {
        ...proposal,
        ...counts.get(proposal.id),
        emailSubject: email?.subject || null,
        emailFrom: email?.forwardedByName || email?.forwardedByAddress || null,
        receivedAt: email?.receivedAt || proposal.createdAt,
      }
    })

    return NextResponse.json({
      items: enrichedItems,
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.ceil(total / query.pageSize),
    })
  } catch (err) {
    if (isEncryptionUnavailableError(err)) {
      throw err
    }
    if (err instanceof ZodError) {
      return NextResponse.json({ error: 'Invalid query parameters' }, { status: 400 })
    }
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    }
    logger.error('Failed to list proposals', { err })
    return NextResponse.json({ error: 'Failed to list proposals' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Proposals',
  methods: {
    GET: {
      summary: 'List proposals',
      description: 'List inbox proposals with optional status filter and pagination',
      responses: [
        { status: 200, description: 'Paginated list of proposals' },
        { status: 401, description: 'Unauthorized' },
      ],
    },
  },
}

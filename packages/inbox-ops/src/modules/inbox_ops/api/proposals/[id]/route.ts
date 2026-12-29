import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxProposalAction, InboxDiscrepancy, InboxEmail } from '../../../data/entities'
import {
  resolveRequestContext,
  resolveProposal,
  handleRouteError,
  isErrorResponse,
} from '../../routeHelpers'
import { serializeInboxEmail } from '../../emails/response'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['inbox_ops.proposals.view'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveRequestContext(req)
    const proposal = await resolveProposal(new URL(req.url), ctx)
    if (isErrorResponse(proposal)) return proposal

    const [rows, discrepancies, email] = await Promise.all([
      findWithDecryption(
        ctx.em,
        InboxProposalAction,
        { proposalId: proposal.id, organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null },
        { orderBy: { sortOrder: 'ASC' } },
        ctx.scope,
      ),
      findWithDecryption(
        ctx.em,
        InboxDiscrepancy,
        { proposalId: proposal.id, organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null },
        { orderBy: { createdAt: 'ASC' } },
        ctx.scope,
      ),
      findOneWithDecryption(
        ctx.em,
        InboxEmail,
        {
          id: proposal.inboxEmailId,
          organizationId: ctx.organizationId,
          tenantId: ctx.tenantId,
          deletedAt: null,
        },
        undefined,
        ctx.scope,
      ),
    ])

    const actions = rows.map((row) => row.metadata?.externalReservation
      ? { ...row, metadata: { ...row.metadata, externalReservation: true } }
      : row)
    return NextResponse.json({
      proposal: {
        ...proposal,
        actions,
      },
      actions,
      discrepancies,
      // The route requires `inbox_ops.proposals.view`, so email content is included;
      // the serializer still strips the internal attachment-ingest columns.
      email: email ? serializeInboxEmail(email, true) : null,
    })
  } catch (err) {
    return handleRouteError(err, 'load proposal')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Proposal detail',
  methods: {
    GET: {
      summary: 'Get proposal detail',
      description: 'Returns proposal with actions (including their decrypted `sourceRefs` provenance, when the extraction cited the email body or a stored attachment), discrepancies, and source email',
      responses: [
        { status: 200, description: 'Full proposal detail' },
        { status: 404, description: 'Proposal not found' },
      ],
    },
  },
}

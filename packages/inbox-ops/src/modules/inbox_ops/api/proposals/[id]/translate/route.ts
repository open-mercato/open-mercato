import { guardInboxMutation, limitInboxGeneration } from '../../../mutation'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxProposal, InboxProposalAction } from '../../../../data/entities'
import type { ProposalTranslationEntry } from '../../../../data/entities'
import { translateProposalSchema } from '../../../../data/validators'
import { resolveErrorTranslate } from '../../../../lib/errorTranslate'
import { translateProposalContent } from '../../../../lib/translationProvider'
import {
  resolveRequestContext,
  resolveProposal,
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

    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    const parsed = translateProposalSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request', details: parsed.error.issues }, { status: 400 })
    }

    const { targetLocale } = parsed.data
    const proposalLanguage = proposal.workingLanguage || 'en'

    if (proposalLanguage === targetLocale) {
      return NextResponse.json({ error: 'Proposal is already in the requested language' }, { status: 400 })
    }

    // Return cached translation if available
    const cached = proposal.translations?.[targetLocale]
    if (cached) {
      return NextResponse.json({ translation: cached, cached: true })
    }

    const guard = await guardInboxMutation(req, ctx, 'inbox_proposal', proposal.id)
    if (!guard.ok) return guard.response
    const limited = await limitInboxGeneration(ctx)
    if (limited) return limited
    // Load actions for translation
    const actions = await findWithDecryption(
      ctx.em,
      InboxProposalAction,
      { proposalId: proposal.id, organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null },
      { orderBy: { sortOrder: 'ASC' } },
      ctx.scope,
    )

    const actionDescriptions: Record<string, string> = {}
    for (const action of actions) {
      actionDescriptions[action.id] = action.description
    }

    const result = await translateProposalContent({
      summary: proposal.summary,
      actionDescriptions,
      sourceLanguage: proposalLanguage,
      targetLocale,
    })

    const entry: ProposalTranslationEntry = {
      summary: result.summary,
      actions: result.actions,
      translatedAt: new Date().toISOString(),
    }

    // Merge under lock against the latest translations after the provider round trip.
    const saved = await ctx.em.fork().transactional(async (tx) => {
      const current = await findOneWithDecryption(tx, InboxProposal, {
        id: proposal.id, ...ctx.scope, isActive: true, deletedAt: null,
      }, { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE }, ctx.scope)
      if (!current) return false
      current.translations = { ...current.translations, [targetLocale]: entry }
      return true
    })
    if (!saved) {
      const translate = await resolveErrorTranslate()
      return NextResponse.json({ error: translate('inbox_ops.errors.proposalChanged', 'Proposal has changed') }, { status: 409 })
    }

    await guard.runAfterSuccess()
    return NextResponse.json({ translation: entry, cached: false })
  } catch (err) {
    return handleRouteError(err, 'translate proposal')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Translate proposal',
  methods: {
    POST: {
      summary: 'Translate proposal content',
      description: 'Translates the proposal summary and action descriptions to the target locale. Results are cached.',
      responses: [
        { status: 200, description: 'Translation result' },
        { status: 400, description: 'Invalid target locale or same language' },
        { status: 404, description: 'Proposal not found' },
      ],
    },
  },
}

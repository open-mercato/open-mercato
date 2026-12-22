import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  runRouteMutationGuards,
  type RouteMutationGuardOperation,
} from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  collectEntityMergeParticipantPreviews,
  type EntityMergeCallerFeatureCheck,
} from '@open-mercato/shared/lib/entities/merge-participants'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRouteRecordReadGuard, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { decimalToString } from '@open-mercato/shared/lib/decimal'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CustomerActivity,
  CustomerComment,
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerDealPersonLink,
  CustomerDealStageTransition,
  CustomerInteraction,
} from '../../../data/entities'
import {
  dealMergeQuerySchema,
  dealMergeRequestSchema,
  dealMergeResponseSchema,
} from '../../../data/validators'
import { listGrantsForViewer, listSharedChannelIds } from '../../../lib/conversationShares'
import {
  resolveAuthActorId,
  resolveCustomersRequestContext,
  type CustomersRequestContext,
} from '../../../lib/interactionRequestContext'
import { buildEmailVisibilityMikroFilter, type EmailVisibilityFilterFragment } from '../../../lib/visibilityFilter'

const DEAL_ENTITY_ID = 'customers:customer_deal'

const logger = createLogger('customers').child({ component: 'deals.merge.route' })

const dealMergePreviewRecordSchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  fields: z.record(z.string(), z.unknown()),
  customFields: z.record(z.string(), z.unknown()),
  people: z.array(z.object({
    id: z.string().uuid(),
    label: z.string(),
    subtitle: z.string().nullable(),
    isPrimary: z.boolean(),
  })),
  companies: z.array(z.object({
    id: z.string().uuid(),
    label: z.string(),
    subtitle: z.string().nullable(),
  })),
  stageTransitions: z.array(z.object({
    stageId: z.string().uuid(),
    pipelineId: z.string().uuid(),
    stageLabel: z.string(),
    stageOrder: z.number().int(),
    transitionedAt: z.string().datetime(),
  })),
  counts: z.object({
    activities: z.number().int().nonnegative(),
    comments: z.number().int().nonnegative(),
    interactions: z.number().int().nonnegative(),
  }),
})

const dealMergePreviewSchema = z.object({
  left: dealMergePreviewRecordSchema,
  right: dealMergePreviewRecordSchema,
  participants: z.array(z.object({
    participantId: z.string(),
    label: z.string(),
    sourceCount: z.number().int().nonnegative(),
    survivorCount: z.number().int().nonnegative(),
    overlapCount: z.number().int().nonnegative(),
  })),
})

const dealMergeErrorSchema = z.object({ error: z.unknown() })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.deals.manage'] },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Preview or merge two deals',
  methods: {
    GET: {
      summary: 'Preview two scoped deals before merge',
      query: dealMergeQuerySchema,
      responses: [{ status: 200, description: 'Scoped Deal merge preview', schema: dealMergePreviewSchema }],
      errors: [
        { status: 400, description: 'Invalid Deal pair', schema: dealMergeErrorSchema },
        { status: 404, description: 'Deal pair not found in scope', schema: dealMergeErrorSchema },
        { status: 500, description: 'Deal merge preview failed', schema: dealMergeErrorSchema },
      ],
    },
    POST: {
      summary: 'Atomically merge two scoped deals',
      requestBody: { contentType: 'application/json', schema: dealMergeRequestSchema },
      responses: [{ status: 200, description: 'Deals merged', schema: dealMergeResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid merge result', schema: dealMergeErrorSchema },
        { status: 404, description: 'Deal pair not found in scope', schema: dealMergeErrorSchema },
        { status: 409, description: 'One of the Deals changed or was deleted', schema: dealMergeErrorSchema },
        { status: 422, description: 'Blocked by a mutation guard, including a guard that tried to change survivorId or sourceId', schema: dealMergeErrorSchema },
        { status: 500, description: 'Deal merge failed', schema: dealMergeErrorSchema },
      ],
    },
  },
}

type DealAssociationLink = CustomerDealPersonLink | CustomerDealCompanyLink

function linkEntityId(link: DealAssociationLink): string {
  const entity = 'person' in link ? link.person : link.company
  return typeof entity === 'string' ? entity : entity.id
}

function associationPayload(link: DealAssociationLink) {
  const entity = 'person' in link ? link.person : link.company
  const record = typeof entity === 'string' ? null : entity
  return {
    id: linkEntityId(link),
    label: record?.displayName ?? linkEntityId(link),
    subtitle: record?.primaryEmail ?? record?.primaryPhone ?? null,
    ...('isPrimary' in link ? { isPrimary: link.isPrimary } : {}),
  }
}

async function filterReadableAssociations(
  links: DealAssociationLink[],
  recordAccess: RecordReadGuard,
) {
  const readable = await recordAccess.filterRows(E.customers.customer_entity, links, linkEntityId)
  if (!recordAccess.isActive || readable.length === 0) return readable.map(associationPayload)

  const records = readable.map((link) => {
    const entity = 'person' in link ? link.person : link.company
    const record = typeof entity === 'string' ? null : entity
    return {
      id: linkEntityId(link),
      ...(record?.displayName != null ? { displayName: record.displayName } : {}),
      ...(record?.primaryEmail != null ? { primaryEmail: record.primaryEmail } : {}),
      ...(record?.primaryPhone != null ? { primaryPhone: record.primaryPhone } : {}),
    }
  })
  const projected = await recordAccess.projectRows(E.customers.customer_entity, records)
  return readable.map((link, index) => {
    const entity = projected[index]
    const id = linkEntityId(link)
    const email = typeof entity?.primaryEmail === 'string' ? entity.primaryEmail : null
    const phone = typeof entity?.primaryPhone === 'string' ? entity.primaryPhone : null
    return {
      id,
      label: typeof entity?.displayName === 'string' ? entity.displayName : id,
      subtitle: email ?? phone ?? null,
      ...('isPrimary' in link ? { isPrimary: link.isPrimary } : {}),
    }
  })
}

async function loadPreviewRecord(
  em: Awaited<ReturnType<typeof resolveCustomersRequestContext>>['em'],
  deal: CustomerDeal,
  visibility: { activities: boolean; interactions: EmailVisibilityFilterFragment | null },
  recordAccess: RecordReadGuard,
) {
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const [rawPeople, rawCompanies, transitions, customValues, activities, comments, interactions] = await Promise.all([
    findWithDecryption(em, CustomerDealPersonLink, { deal: deal.id }, { populate: ['person'] }, scope),
    findWithDecryption(em, CustomerDealCompanyLink, { deal: deal.id }, { populate: ['company'] }, scope),
    findWithDecryption(em, CustomerDealStageTransition, { deal: deal.id, deletedAt: null }, {
      orderBy: { transitionedAt: 'ASC' },
    }, scope),
    loadCustomFieldValues({
      em,
      entityId: DEAL_ENTITY_ID,
      recordIds: [deal.id],
      tenantIdByRecord: { [deal.id]: deal.tenantId },
      organizationIdByRecord: { [deal.id]: deal.organizationId },
      tenantFallbacks: [deal.tenantId],
    }),
    visibility.activities ? em.count(CustomerActivity, { ...scope, deal: deal.id }) : 0,
    visibility.activities ? em.count(CustomerComment, { ...scope, deal: deal.id, deletedAt: null }) : 0,
    visibility.interactions
      ? em.count(CustomerInteraction, { ...scope, dealId: deal.id, deletedAt: null, ...visibility.interactions })
      : 0,
  ])
  const [people, companies] = await Promise.all([
    filterReadableAssociations(rawPeople, recordAccess),
    filterReadableAssociations(rawCompanies, recordAccess),
  ])
  return {
    id: deal.id,
    createdAt: deal.createdAt.toISOString(),
    updatedAt: deal.updatedAt.toISOString(),
    fields: {
      title: deal.title,
      description: deal.description ?? null,
      status: deal.status,
      pipelineStage: deal.pipelineStage ?? null,
      pipelineId: deal.pipelineId ?? null,
      pipelineStageId: deal.pipelineStageId ?? null,
      valueAmount: deal.valueAmount == null ? null : decimalToString(deal.valueAmount),
      valueCurrency: deal.valueCurrency ?? null,
      probability: deal.probability ?? null,
      expectedCloseAt: deal.expectedCloseAt?.toISOString() ?? null,
      ownerUserId: deal.ownerUserId ?? null,
      source: deal.source ?? null,
      closureOutcome: deal.closureOutcome === 'won' || deal.closureOutcome === 'lost' ? deal.closureOutcome : null,
      lossReasonId: deal.lossReasonId ?? null,
      lossNotes: deal.lossNotes ?? null,
    },
    customFields: normalizeCustomFieldResponse(customValues[deal.id]) ?? {},
    people,
    companies,
    stageTransitions: transitions.map((transition) => ({
      stageId: transition.stageId,
      pipelineId: transition.pipelineId,
      stageLabel: transition.stageLabel,
      stageOrder: transition.stageOrder,
      transitionedAt: transition.transitionedAt.toISOString(),
    })),
    counts: { activities, comments, interactions },
  }
}

type Translate = (key: string, fallback?: string) => string

async function respondWithError(error: unknown, operation: 'preview' | 'merge'): Promise<Response> {
  if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
  const { translate } = await resolveTranslations()
  if (error instanceof z.ZodError) {
    return NextResponse.json({
      error: translate('customers.deals.merge.errors.validation_failed', 'Deal merge request is invalid'),
      details: error.issues,
    }, { status: 400 })
  }
  const code = operation === 'preview' ? 'customers.deal_merge_preview_failed' : 'customers.deal_merge_failed'
  logger.error(operation === 'preview' ? 'Deal merge preview failed' : 'Deal merge failed', { err: error })
  getTelemetryRuntime()?.reportError(error, { module: 'customers', code })
  return NextResponse.json({
    error: operation === 'preview'
      ? translate('customers.deals.merge.errors.preview_failed', 'Failed to load the deals for comparison')
      : translate('customers.deals.merge.errors.merge_failed', 'Deal merge failed'),
  }, { status: 500 })
}

function notFoundError(translate: Translate) {
  return notFound(translate('customers.deals.merge.errors.not_found', 'Deal not found'))
}

function createCallerFeatureCheck(
  context: CustomersRequestContext,
  organizationId: string,
): EntityMergeCallerFeatureCheck {
  let rbac: RbacService | undefined
  try {
    rbac = context.container.resolve('rbacService') as RbacService | undefined
  } catch (error) {
    logger.warn('rbacService unavailable for Deal merge preview feature check', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.deal_merge_rbac_unavailable' })
  }
  const actorId = resolveAuthActorId(context.auth)
  return async (required) => {
    if (required.length === 0) return true
    if (!rbac) return false
    return rbac.userHasAllFeatures(actorId, [...required], {
      tenantId: context.auth.tenantId,
      organizationId,
    })
  }
}

export async function GET(request: Request): Promise<Response> {
  try {
    const { translate } = await resolveTranslations()
    const context = await resolveCustomersRequestContext(request)
    const query = dealMergeQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams.entries()))
    if (!context.selectedOrganizationId) throw notFoundError(translate)
    const deals = await findWithDecryption(context.em, CustomerDeal, {
      id: { $in: [query.left, query.right] },
      tenantId: context.auth.tenantId,
      organizationId: context.selectedOrganizationId,
      deletedAt: null,
    }, {}, { tenantId: context.auth.tenantId, organizationId: context.selectedOrganizationId })
    const left = deals.find((deal) => deal.id === query.left)
    const right = deals.find((deal) => deal.id === query.right)
    if (!left || !right) throw notFoundError(translate)
    const recordAccess = resolveRouteRecordReadGuard(context.container, { request, auth: context.auth })
    const readableIds = await recordAccess.filterIds(E.customers.customer_deal, [left.id, right.id])
    if (readableIds.length !== 2) throw notFoundError(translate)
    const scope = { tenantId: context.auth.tenantId, organizationId: context.selectedOrganizationId }
    const callerHasFeatures = createCallerFeatureCheck(context, scope.organizationId)
    const [canViewActivities, canViewInteractions] = await Promise.all([
      callerHasFeatures(['customers.activities.view']),
      callerHasFeatures(['customers.interactions.view']),
    ])
    let emailVisibility: EmailVisibilityFilterFragment | null = null
    if (canViewInteractions) {
      const currentUserId = context.auth.isApiKey ? null : context.auth.sub ?? null
      const [sharedConversations, sharedChannelIds] = await Promise.all([
        listGrantsForViewer(context.em, scope, currentUserId),
        listSharedChannelIds(context.em, scope, currentUserId),
      ])
      emailVisibility = buildEmailVisibilityMikroFilter({
        currentUserId, userFeatures: undefined, sharedConversations, sharedChannelIds,
      })
    }
    const visibility = { activities: canViewActivities, interactions: emailVisibility }
    const [leftPreview, rightPreview, participantPreviews] = await Promise.all([
      loadPreviewRecord(context.em, left, visibility, recordAccess),
      loadPreviewRecord(context.em, right, visibility, recordAccess),
      collectEntityMergeParticipantPreviews({
        ...scope,
        em: context.em,
        entityId: DEAL_ENTITY_ID,
        survivorId: left.id,
        sourceId: right.id,
        callerHasFeatures,
      }),
    ])
    return NextResponse.json({ left: leftPreview, right: rightPreview, participants: participantPreviews })
  } catch (error) {
    return respondWithError(error, 'preview')
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const { translate } = await resolveTranslations()
    const context = await resolveCustomersRequestContext(request)
    let input = dealMergeRequestSchema.parse(await readJsonSafe(request, {}))
    if (!context.selectedOrganizationId) throw notFoundError(translate)
    const auth = {
      tenantId: context.auth.tenantId,
      organizationId: context.selectedOrganizationId,
      userId: resolveAuthActorId(context.auth),
    }
    const { survivorId, sourceId } = input
    const afterSuccess: Array<() => Promise<void>> = []
    const guardTargets: Array<{ resourceId: string; operation: RouteMutationGuardOperation }> = [
      { resourceId: survivorId, operation: 'custom' },
      { resourceId: sourceId, operation: 'delete' },
    ]
    for (const { resourceId, operation } of guardTargets) {
      const guarded = await runRouteMutationGuards({
        container: context.container,
        req: request,
        auth,
        input: {
          resourceKind: 'customers.deal',
          resourceId,
          operation,
          mutationPayload: input,
        },
      })
      if (!guarded.ok) return guarded.response
      if (guarded.modifiedPayload) {
        const rewritten = dealMergeRequestSchema.parse({ ...input, ...guarded.modifiedPayload })
        if (rewritten.survivorId !== survivorId || rewritten.sourceId !== sourceId) {
          logger.warn('Mutation guard tried to retarget a Deal merge', { survivorId, sourceId, resourceId, operation })
          return NextResponse.json({
            error: translate(
              'customers.deals.merge.errors.guard_retarget',
              'The merge was blocked because a safety check changed which deals are merged.',
            ),
            code: 'guard_retarget_rejected',
          }, { status: 422 })
        }
        input = rewritten
      }
      afterSuccess.push(guarded.runAfterSuccess)
    }
    const commandBus = context.container.resolve('commandBus') as CommandBus
    await commandBus.execute('customers.deals.merge', {
      input: { ...input, survivorId, sourceId },
      ctx: context.commandContext,
    })
    for (const runAfterSuccess of afterSuccess) await runAfterSuccess()
    return NextResponse.json(dealMergeResponseSchema.parse({
      ok: true,
      survivorId,
      sourceId,
    }), { status: 200 })
  } catch (error) {
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithError(error, 'merge')
  }
}

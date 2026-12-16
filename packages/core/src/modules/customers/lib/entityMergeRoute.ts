import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards, type RouteMutationGuardOperation } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { collectEntityMergeParticipantPreviews } from '@open-mercato/shared/lib/entities/merge-participants'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { entityMergeQuerySchema, personMergeRequestSchema, companyMergeRequestSchema } from '../data/validators'
import { resolveCustomersRequestContext, resolveAuthActorId } from './interactionRequestContext'
import { loadCustomerMergeRecords, loadCustomerMergePreviews, customerMergeProfileEntityId, type CustomerMergeKind } from './entityMergeRecords'
import { customerMergeFeatureCheck, customerMergePreflight } from './entityMergePreflight'
import { CUSTOMER_ENTITY_ID } from './customFieldRouting'

const logger = createLogger('customers').child({ component: 'entity.merge.route' })
const errorSchema = z.object({ error: z.unknown(), code: z.string().optional() })
const responseSchema = z.object({
  ok: z.literal(true), survivorId: z.string().uuid(), sourceId: z.string().uuid(),
  moved: z.record(z.string(), z.object({ moved: z.number(), deduplicated: z.number() })),
})
const previewRecordSchema = z.object({ id: z.string().uuid(), profileId: z.string().uuid(), organizationId: z.string().uuid().optional(), createdAt: z.string(), updatedAt: z.string(), fields: z.record(z.string(), z.unknown()), customFields: z.record(z.string(), z.unknown()), addresses: z.array(z.record(z.string(), z.unknown())) })

export function customerMergeRoute(kind: CustomerMergeKind) {
  const collection = kind === 'person' ? 'people' : 'companies'
  const schema = kind === 'person' ? personMergeRequestSchema : companyMergeRequestSchema
  const required = [`customers.${collection}.manage`, `customers.${collection}.merge`]
  async function errorResponse(error: unknown) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interception = getCommandInterceptorHttpRejection(error)
    if (interception) return NextResponse.json(interception.body, { status: interception.status })
    const { translate } = await resolveTranslations()
    if (error instanceof z.ZodError) return NextResponse.json({ error: translate('customers.merge.errors.validation_failed'), details: error.issues }, { status: 400 })
    logger.error('Customer merge request failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.merge_request_failed' })
    return NextResponse.json({ error: translate('customers.merge.errors.merge_failed') }, { status: 500 })
  }
  async function resolve(request: Request) {
    const context = await resolveCustomersRequestContext(request)
    const { translate } = await resolveTranslations()
    if (!context.selectedOrganizationId) throw notFound(translate('customers.merge.errors.not_found'))
    const scope = { tenantId: context.auth.tenantId, organizationId: context.selectedOrganizationId }
    const callerHasFeatures = customerMergeFeatureCheck(context.commandContext, scope.organizationId)
    if (!await callerHasFeatures(required)) throw new CrudHttpError(403, { error: translate('customers.merge.errors.forbidden') })
    return { context, scope, callerHasFeatures, translate }
  }
  return {
    metadata: { GET: { requireAuth: true, requireFeatures: required }, POST: { requireAuth: true, requireFeatures: required } },
    openApi: {
      tag: 'Customers', summary: `Preview or merge ${collection}`,
      methods: {
        GET: { summary: 'Preview scoped customer merge', query: entityMergeQuerySchema,
          responses: [{ status: 200, description: 'Merge comparison and preflight', schema: z.object({ left: previewRecordSchema, right: previewRecordSchema, survivorId: z.string().uuid(), participants: z.array(z.unknown()), preflight: z.unknown() }) }],
          errors: [400, 403, 404, 500].map((status) => ({ status, description: 'Merge preview rejected', schema: errorSchema })),
        },
        POST: { summary: 'Merge scoped customers atomically', requestBody: { contentType: 'application/json', schema },
          responses: [{ status: 200, description: 'Customer merged', schema: responseSchema }],
          errors: [400, 403, 404, 409, 422, 500].map((status) => ({ status, description: 'Merge rejected', schema: errorSchema })),
        },
      },
    } satisfies OpenApiRouteDoc,
    async GET(request: Request): Promise<Response> {
      try {
        const { context, scope, callerHasFeatures, translate } = await resolve(request)
        const params = new URL(request.url).searchParams
        const rawSurvivorId = params.get('survivorId')
        const query = entityMergeQuerySchema.parse({
          left: params.get('left'),
          right: params.get('right'),
          ...(rawSurvivorId ? { survivorId: rawSurvivorId } : {}),
        })
        const records = await loadCustomerMergeRecords(context.em, kind, [query.left, query.right], scope)
        const left = records.find((record) => record.entity.id === query.left)
        const right = records.find((record) => record.entity.id === query.right)
        if (!left || !right) throw notFound(translate('customers.merge.errors.not_found'))
        const recordAccess = resolveRouteRecordReadGuard(context.container, { request, auth: context.auth })
        const readableIds = await recordAccess.filterIds(CUSTOMER_ENTITY_ID, [left.entity.id, right.entity.id])
        if (readableIds.length !== 2) throw notFound(translate('customers.merge.errors.not_found'))
        const keepRight = Boolean(query.survivorId && query.survivorId.toLowerCase() === right.entity.id.toLowerCase())
        const survivor = keepRight ? right : left
        const source = keepRight ? left : right
        const participantInput = { em: context.em, ...scope, entityId: CUSTOMER_ENTITY_ID, survivorId: survivor.entity.id, sourceId: source.entity.id,
          callerHasFeatures, decisionContext: { leftId: left.entity.id, rightId: right.entity.id, confirmations: [], choices: {} },
          relatedRecords: [{ entityId: customerMergeProfileEntityId(kind), survivorId: survivor.profile.id, sourceId: source.profile.id }],
        }
        const [previews, participants, preflight] = await Promise.all([
          loadCustomerMergePreviews(context.em, kind, [left, right], scope, recordAccess),
          collectEntityMergeParticipantPreviews(participantInput), customerMergePreflight(participantInput, kind),
        ])
        return NextResponse.json({ left: previews[0], right: previews[1], survivorId: survivor.entity.id, participants, preflight })
      } catch (error) { return errorResponse(error) }
    },
    async POST(request: Request): Promise<Response> {
      try {
        const { context, scope, translate } = await resolve(request)
        let input = schema.parse(await readJsonSafe(request, {}))
        const identity = { survivorId: input.survivorId, sourceId: input.sourceId, leftId: input.leftId, rightId: input.rightId }
        const afterSuccess: Array<() => Promise<void>> = []
        const targets: Array<{ resourceId: string; operation: RouteMutationGuardOperation; expectedUpdatedAt: string }> = [
          { resourceId: input.survivorId, operation: 'custom', expectedUpdatedAt: input.survivorUpdatedAt },
          { resourceId: input.sourceId, operation: 'delete', expectedUpdatedAt: input.sourceUpdatedAt },
        ]
        for (const { expectedUpdatedAt, ...target } of targets) {
          const headers = new Headers(request.headers)
          headers.set(OPTIMISTIC_LOCK_HEADER_NAME, expectedUpdatedAt)
          const guarded = await runRouteMutationGuards({ container: context.container, req: new Request(request.url, { method: request.method, headers }),
            auth: { ...scope, userId: resolveAuthActorId(context.auth) },
            input: { resourceKind: `customers.${kind}`, ...target, mutationPayload: input },
          })
          if (!guarded.ok) return guarded.response
          if (guarded.modifiedPayload) {
            input = schema.parse({ ...input, ...guarded.modifiedPayload })
            if (Object.entries(identity).some(([key, value]) => input[key as keyof typeof identity] !== value)) {
              throw new CrudHttpError(422, { error: translate('customers.merge.errors.guard_retarget'), code: 'guard_retarget_rejected' })
            }
          }
          afterSuccess.push(guarded.runAfterSuccess)
        }
        const { result } = await (context.container.resolve('commandBus') as CommandBus).execute<unknown, { participantResults: Record<string, { moved: number; deduplicated: number }> }>(`customers.${collection}.merge`, { input, ctx: context.commandContext })
        for (const run of afterSuccess) {
          try { await run() } catch (error) {
            logger.warn('Customer merge post-success guard failed', { err: error })
            getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.merge_after_success_failed' })
          }
        }
        return NextResponse.json(responseSchema.parse({
          ok: true, survivorId: input.survivorId, sourceId: input.sourceId,
          moved: Object.fromEntries(Object.entries(result.participantResults).map(([id, value]) => [id, { moved: value.moved, deduplicated: value.deduplicated }])),
        }))
      } catch (error) { return errorResponse(error) }
    },
  }
}

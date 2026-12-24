import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandExecuteResult, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveExactDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseSelectedOrganizationCookie } from '@open-mercato/shared/lib/scope/cookies'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  priceBatchDeleteSchema,
  priceBatchOpenApiRequestSchema,
  priceBatchRequestSchema,
  priceBatchUpsertSchema,
  priceCreateSchema,
  priceUpdateSchema,
} from '../../../data/validators'
import type {
  CatalogPriceBatchResponse,
  CatalogPriceBatchResult,
} from '../../../lib/priceBatchProtocol'
import { parseScopedCommandInput } from '../../utils'

const logger = createLogger('catalog')
const RESOURCE_KIND = 'catalog.price'
const PRICE_AMOUNT_FIELDS = ['unitPriceNet', 'unitPriceGross'] as const
const HTTP_METHODS = { create: 'POST', update: 'PUT', delete: 'DELETE' } as const
const rowObject = z.record(z.string(), z.unknown())
const rowIdSchema = z.uuid()

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['catalog.pricing.manage'] },
}

type PriceMutationResult = { priceId: string; updatedAt?: string }
type Translate = Awaited<ReturnType<typeof resolveTranslations>>['translate']
type BatchContext = CommandRuntimeContext & {
  auth: NonNullable<CommandRuntimeContext['auth']> & { tenantId: string }
  selectedOrganizationId: string
  request: Request
}
type RowTarget = Pick<CatalogPriceBatchResult, 'action' | 'index' | 'id'>

function invalidPrice(translate: Translate) {
  return new CrudHttpError(400, { error: translate('errors.invalid_input', 'Invalid input') })
}

function checkTarget(
  body: Record<string, unknown>,
  target: RowTarget,
  ctx: BatchContext,
  translate: Translate,
) {
  if (
    body.id !== target.id ||
    (body.tenantId !== undefined && body.tenantId !== ctx.auth.tenantId) ||
    (body.organizationId !== undefined && body.organizationId !== ctx.selectedOrganizationId) ||
    body.tenant_id !== undefined ||
    body.organization_id !== undefined ||
    body.expectedUpdatedAt !== undefined
  ) {
    throw invalidPrice(translate)
  }
}

function parsePriceMutation(
  body: Record<string, unknown>,
  target: RowTarget,
  ctx: BatchContext,
  translate: Translate,
): Record<string, unknown> {
  checkTarget(body, target, ctx, translate)
  if (target.action === 'delete') {
    if (Object.keys(body).some((key) => key !== 'id')) throw invalidPrice(translate)
    return { id: target.id }
  }
  const schema = target.action === 'create' ? priceCreateSchema : priceUpdateSchema
  const parsed = parseScopedCommandInput(schema, body, ctx, translate, { rejectUnknownFields: true })
  const input = withExactAmounts(parsed, body, PRICE_AMOUNT_FIELDS)
  if (target.action === 'update' && body.customFields && !Array.isArray(body.customFields)
    && typeof body.customFields === 'object' && Object.keys(body.customFields).length === 0
    && !input.customFields) {
    return { ...input, customFields: {} }
  }
  return input
}

function rowRequest(
  req: Request,
  action: RowTarget['action'],
  body: Record<string, unknown>,
  expectedUpdatedAt?: string,
) {
  const headers = new Headers(req.headers)
  headers.delete('content-length')
  headers.delete(OPTIMISTIC_LOCK_HEADER_NAME)
  if (expectedUpdatedAt) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, expectedUpdatedAt)
  return new Request(req.url, { method: HTTP_METHODS[action], headers, body: JSON.stringify(body) })
}

function rowError(
  error: unknown,
  target: RowTarget,
  translate: Translate,
): CatalogPriceBatchResult {
  const rejection = isCrudHttpError(error) ? error : getCommandInterceptorHttpRejection(error)
  if (error instanceof z.ZodError) {
    return { ...target, ok: false, status: 400, error: translate('errors.invalid_input', 'Invalid input') }
  }
  if (rejection && rejection.status >= 400 && rejection.status < 500) {
    const body = rejection.body ?? {}
    const { error: message, code, currentUpdatedAt, expectedUpdatedAt } = body
    return {
      ...target,
      ok: false,
      status: rejection.status,
      error: typeof message === 'string' ? translate(message, message) : translate('errors.invalid_input', 'Invalid input'),
      ...(typeof code === 'string' && { code }),
      ...(typeof currentUpdatedAt === 'string' && { currentUpdatedAt }),
      ...(typeof expectedUpdatedAt === 'string' && { expectedUpdatedAt }),
    }
  }
  logger.error('Catalog price batch row failed', { action: target.action, err: error })
  reportTelemetryError(error, { module: 'catalog', code: 'catalog.price_batch_row_failed' })
  return { ...target, ok: false, status: 500, error: translate('api.errors.internal', 'Internal server error') }
}

async function mutatePriceRow(
  raw: unknown,
  target: RowTarget,
  ctx: BatchContext,
  translate: Translate,
): Promise<CatalogPriceBatchResult> {
  try {
    const row = rowObject.parse(raw)
    const { expectedUpdatedAt, ...body } = target.action === 'delete'
      ? priceBatchDeleteSchema.parse(row)
      : priceBatchUpsertSchema.parse(row)
    if (['tenantId', 'organizationId', 'tenant_id', 'organization_id'].some((key) => key in body)) {
      throw invalidPrice(translate)
    }
    const request = rowRequest(ctx.request, target.action, body, expectedUpdatedAt)
    const input = parsePriceMutation(body, target, ctx, translate)
    const guard = await runRouteMutationGuards({
      container: ctx.container,
      req: request,
      auth: {
        userId: ctx.auth.sub,
        tenantId: ctx.auth.tenantId,
        organizationId: ctx.selectedOrganizationId,
        organizationScope: ctx.organizationScope,
      },
      input: {
        resourceKind: RESOURCE_KIND,
        resourceId: target.id,
        operation: target.action,
        mutationPayload: target.action === 'delete' ? null : input,
      },
    })
    if (!guard.ok) throw new CrudHttpError(guard.errorStatus, guard.errorBody)
    let guardedInput = input
    if (guard.modifiedPayload) {
      const guardedBody = { ...guard.modifiedPayload }
      for (const amountField of PRICE_AMOUNT_FIELDS) {
        const exactField = amountField + 'Exact'
        if (typeof guardedBody[amountField] === 'number') {
          guardedBody[amountField] = resolveExactDecimal(guardedBody[exactField], guardedBody[amountField])
        }
        delete guardedBody[exactField]
      }
      guardedInput = parsePriceMutation(guardedBody, target, ctx, translate)
    }
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const commandBus = ctx.container.resolve<CommandBus>('commandBus')
    let execution!: CommandExecuteResult<PriceMutationResult>
    await withAtomicFlush(em, [async () => {
      const transactionLifetime = getTransactionLifetime(em)
      if (!transactionLifetime) throw new Error('[internal] Missing price batch transaction lifetime')
      execution = await commandBus.execute<Record<string, unknown>, PriceMutationResult>(
        `catalog.prices.${target.action}`,
        {
          input: guardedInput,
          ctx: {
            ...ctx,
            request,
            transactionalEm: em,
            transactionLifetime,
            beforeTransactionalWrite: async (_em, finalInput) => {
              checkTarget(rowObject.parse(finalInput), target, ctx, translate)
            },
          },
          metadata: {
            resourceKind: RESOURCE_KIND,
            tenantId: ctx.auth.tenantId,
            organizationId: ctx.selectedOrganizationId,
            resourceId: target.id,
          },
        },
      )
    }], { transaction: true, label: `catalog.prices.batch.${target.action}` })

    const { priceId, updatedAt } = execution.result
    const entry = execution.logEntry
    const operation = entry?.id && entry.undoToken && entry.commandId && entry.createdAt
      ? {
          id: entry.id,
          undoToken: entry.undoToken,
          commandId: entry.commandId,
          actionLabel: entry.actionLabel ?? null,
          resourceKind: entry.resourceKind ?? RESOURCE_KIND,
          resourceId: entry.resourceId ?? priceId,
          executedAt: new Date(entry.createdAt).toISOString(),
        }
      : undefined
    await guard.runAfterSuccess(priceId)
    return { ...target, ok: true, id: priceId, updatedAt: updatedAt ?? null, ...(operation && { operation }) }
  } catch (error) {
    return rowError(error, target, translate)
  }
}

export async function POST(request: Request, context: { auth: AuthContext }) {
  const { translate } = await resolveTranslations()
  const { auth } = context
  if (!auth?.tenantId || !auth.sub) {
    return Response.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const tenantId = auth.tenantId
  const container = await createRequestContainer()
  let scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (scope.selectionRejected) {
    return Response.json({
      error: translate('api.errors.organizationSelectionInvalid', 'Select an available organization and try again.'),
      code: 'organization_selection_invalid',
    }, { status: 422 })
  }
  const actorTenantId = auth.actorTenantId === undefined ? auth.tenantId : auth.actorTenantId
  if (
    !scope.selectedId && scope.filterIds === null && scope.allowedIds === null &&
    actorTenantId && actorTenantId === scope.tenantId &&
    !parseSelectedOrganizationCookie(request.headers.get('cookie'))
  ) {
    const homeId = resolveActiveOrganizationId(auth)
    if (homeId) {
      const homeScope = await resolveOrganizationScopeForRequest({ container, auth, request, selectedId: homeId })
      if (!homeScope.selectionRejected && homeScope.selectedId === homeId) scope = homeScope
    }
  }
  if (!scope.selectedId) {
    return Response.json({ error: translate('catalog.errors.organization_required', 'Organization context is required.') }, { status: 400 })
  }
  if ((scope.tenantId && scope.tenantId !== tenantId) || scope.filterIds?.length === 0) {
    return Response.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const batch = priceBatchRequestSchema.safeParse(await readJsonSafe(request, null))
  if (!batch.success) {
    return Response.json({
      error: translate('errors.invalid_input', 'Invalid input'),
      details: batch.error.issues.map(({ message, path }) => ({ message: translate(message, message), path })),
    }, { status: 400 })
  }
  const ctx: BatchContext = {
    auth: { ...auth, tenantId },
    container,
    request,
    organizationScope: { ...scope, filterIds: [scope.selectedId], allowedIds: [scope.selectedId] },
    selectedOrganizationId: scope.selectedId,
    organizationIds: [scope.selectedId],
  }
  const results: CatalogPriceBatchResult[] = []
  for (const [collection, rows] of [['upserts', batch.data.upserts ?? []], ['deletes', batch.data.deletes ?? []]] as const) {
    for (const [index, raw] of rows.entries()) {
      const row = rowObject.safeParse(raw)
      const candidateId = row.success ? row.data.id : undefined
      const id = rowIdSchema.safeParse(candidateId)
      const action = collection === 'deletes' ? 'delete' : candidateId === undefined ? 'create' : 'update'
      results.push(await mutatePriceRow(raw, { action, index, ...(id.success && { id: id.data }) }, ctx, translate))
    }
  }
  return Response.json({ results } satisfies CatalogPriceBatchResponse)
}

const resultSchema = z.object({
  index: z.number().int().nonnegative(),
  action: z.enum(['create', 'update', 'delete']),
})
const operationSchema = z.object({
  id: z.string(),
  undoToken: z.string(),
  commandId: z.string(),
  actionLabel: z.string().nullable(),
  resourceKind: z.string().nullable(),
  resourceId: z.string().nullable(),
  executedAt: z.iso.datetime(),
})
const resultsSchema = z.discriminatedUnion('ok', [
  resultSchema.extend({
    ok: z.literal(true),
    id: z.uuid(),
    updatedAt: z.iso.datetime().nullable(),
    operation: operationSchema.optional(),
  }),
  resultSchema.extend({
    ok: z.literal(false),
    id: z.uuid().optional(),
    status: z.number().int(),
    error: z.string(),
    code: z.string().optional(),
    currentUpdatedAt: z.iso.datetime().optional(),
    expectedUpdatedAt: z.iso.datetime().optional(),
  }),
])
const errorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Catalog',
  summary: 'Apply a batch of catalog price changes',
  methods: {
    POST: {
      summary: 'Create, update, and delete catalog prices',
      description: 'Processes up to 50 prices independently in the selected organization. Results are ordered by upsert index and then delete index. Each update or delete needs the expected version of its price. A delete has no persisted version and returns null for updatedAt.',
      requestBody: { contentType: 'application/json', schema: priceBatchOpenApiRequestSchema },
      responses: [
        { status: 200, description: 'Per-price results, including any individual failures', schema: z.object({ results: z.array(resultsSchema) }) },
      ],
      errors: [
        { status: 400, description: 'Invalid batch or missing organization selection', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Missing pricing management access', schema: errorSchema },
        { status: 422, description: 'Organization selection is no longer available', schema: errorSchema },
      ],
    },
  },
}

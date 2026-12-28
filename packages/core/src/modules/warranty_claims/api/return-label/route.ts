import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { normalizeIsoToken } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards, type RouteMutationGuardResult } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { withScopedPayload } from '@open-mercato/shared/lib/api/scoped'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { claimSetReturnLabelSchema, type ClaimSetReturnLabelInput } from '../../data/validators'
import type {
  WarrantyReturnLabelProvider,
  WarrantyReturnLabelResult,
} from '../../services/returnLabelProvider'
import {
  recordReturnLabelNotConfigured,
  recordReturnLabelReconciling,
  reserveOrReplayReturnLabelOperation,
  type ReturnLabelCreatedPayload,
} from '../../lib/returnLabelOperations'
import { WARRANTY_CLAIM_RESOURCE_KIND } from '../../commands/shared'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('warranty_claims')

function reportReturnLabelError(err: unknown, code: string, operationId?: string): void {
  try {
    reportTelemetryError(
      err instanceof Error ? err : new Error(code),
      {
        module: 'warranty_claims',
        code,
        ...(operationId ? { attributes: { operationId } } : {}),
      },
    )
  } catch (telemetryErr) {
    logger.debug('warranty_claims.return-label.telemetry_report_failed', {
      code,
      operationId,
      errorName: telemetryErr instanceof Error ? telemetryErr.name : typeof telemetryErr,
    })
  }
}

type ActionRouteContext = {
  ctx: CommandRuntimeContext
  tenantId: string
  organizationId: string
  translate: (key: string, fallback?: string) => string
}

type ReturnLabelCreatedResponse = {
  status: 'created'
  labelUrl: string | null
  trackingNumber: string | null
  carrier: string | null
}
type ReturnLabelCommandResult = Omit<ReturnLabelCreatedResponse, 'status'> & { claimId: string }

const uuid = z.string().uuid()
const returnLabelText = (max: number) => z.string().trim().min(1).max(max).optional()
const optimisticLockTokenSchema = z.string().datetime().nullable().optional()

const returnLabelRequestSchema = z
  .object({
    claimId: uuid,
    manual: z.boolean().optional(),
    labelUrl: returnLabelText(2048),
    trackingNumber: returnLabelText(191),
    carrier: returnLabelText(120),
    updatedAt: optimisticLockTokenSchema,
    idempotencyKey: returnLabelText(191),
  })
  .strict()

type ReturnLabelRequest = z.infer<typeof returnLabelRequestSchema>

const returnLabelResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('created'),
    labelUrl: z.string().nullable(),
    trackingNumber: z.string().nullable(),
    carrier: z.string().nullable(),
  }),
  z.object({ status: z.literal('notConfigured') }),
])

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['warranty_claims.claim.manage'] },
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

async function resolveActionContext(
  req: Request,
  translate: ActionRouteContext['translate'],
): Promise<ActionRouteContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('warranty_claims.errors.unauthorized', 'Unauthorized') })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  if (!organizationId) {
    throw new CrudHttpError(400, { error: translate('warranty_claims.errors.organization_required', 'Organization context is required.') })
  }
  return {
    ctx: {
      container,
      auth,
      organizationScope: scope,
      selectedOrganizationId: organizationId,
      organizationIds: scope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
      request: req,
    },
    tenantId: auth.tenantId,
    organizationId,
    translate,
  }
}

function toReturnLabelRequest(payload: Record<string, unknown>): ReturnLabelRequest {
  return returnLabelRequestSchema.parse({
    claimId: payload.claimId ?? payload.id,
    manual: payload.manual,
    labelUrl: payload.labelUrl,
    trackingNumber: payload.trackingNumber,
    carrier: payload.carrier,
    updatedAt: payload.updatedAt,
    idempotencyKey: payload.idempotencyKey,
  })
}

function resolveRequestIdempotencyKey(
  req: Request,
  bodyKey: string | undefined,
  translate: ActionRouteContext['translate'],
): string | null {
  const rawHeader = req.headers.get('idempotency-key')
  if (rawHeader !== null && rawHeader.trim().length === 0) {
    throw new CrudHttpError(400, { error: translate('warranty_claims.errors.invalidInput', 'Invalid input') })
  }
  const headerKey = rawHeader ? rawHeader.trim() : null
  if (headerKey && headerKey.length > 191) {
    throw new CrudHttpError(400, { error: translate('warranty_claims.errors.invalidInput', 'Invalid input') })
  }
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new CrudHttpError(400, { error: translate('warranty_claims.errors.invalidInput', 'Invalid input') })
  }
  return headerKey ?? bodyKey ?? null
}

function resolveExpectedUpdatedAt(
  req: Request,
  bodyUpdatedAt: string | null | undefined,
  translate: ActionRouteContext['translate'],
): string | null {
  const rawHeader = readOptimisticLockExpected(req)
  const headerIso = rawHeader ? normalizeIsoToken(rawHeader) : null
  if (rawHeader && !headerIso) {
    throw new CrudHttpError(400, { error: translate('warranty_claims.errors.invalidInput', 'Invalid input') })
  }
  const bodyIso = bodyUpdatedAt ? normalizeIsoToken(bodyUpdatedAt) : null
  if (headerIso && bodyIso && headerIso !== bodyIso) {
    throw new CrudHttpError(400, { error: translate('warranty_claims.errors.invalidInput', 'Invalid input') })
  }
  return bodyIso ?? headerIso ?? bodyUpdatedAt ?? null
}

function assertProviderLabelUrlHasNoCredentials(labelUrl: string | undefined): void {
  if (!labelUrl) return
  const parsed = new URL(labelUrl)
  if (parsed.username || parsed.password) {
    throw new Error('Provider label URL must not contain embedded credentials')
  }
}

function isManualRequest(input: ReturnLabelRequest): boolean {
  return input.manual === true
    || input.labelUrl !== undefined
    || input.trackingNumber !== undefined
    || input.carrier !== undefined
}

function toSetReturnLabelInput(
  input: ReturnLabelRequest,
  context: ActionRouteContext,
  operationMeta?: {
    operationId: string
    operationLeaseToken: string
    externalLabelId?: string
    expectedUpdatedAt?: Date | null
  },
): ClaimSetReturnLabelInput {
  const scopedPayload = withScopedPayload({
    id: input.claimId,
    labelUrl: input.labelUrl,
    trackingNumber: input.trackingNumber,
    carrier: input.carrier,
    updatedAt: operationMeta?.expectedUpdatedAt
      ? operationMeta.expectedUpdatedAt.toISOString()
      : input.updatedAt,
    ...(operationMeta
      ? {
          operationId: operationMeta.operationId,
          operationLeaseToken: operationMeta.operationLeaseToken,
          ...(operationMeta.externalLabelId ? { externalLabelId: operationMeta.externalLabelId } : {}),
        }
      : {}),
  }, context.ctx, context.translate)
  return claimSetReturnLabelSchema.parse(scopedPayload)
}

async function runGuard(
  req: Request,
  context: ActionRouteContext,
  input: ReturnLabelRequest,
): Promise<RouteMutationGuardResult> {
  const userId = context.ctx.auth?.sub
  if (!userId) {
    throw new CrudHttpError(401, { error: context.translate('warranty_claims.errors.unauthorized', 'Unauthorized') })
  }
  return runRouteMutationGuards({
    container: context.ctx.container,
    req,
    auth: {
      userId,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    },
    input: {
      resourceKind: WARRANTY_CLAIM_RESOURCE_KIND,
      resourceId: input.claimId,
      operation: 'custom',
      mutationPayload: { ...input },
    },
  })
}

async function executeSetReturnLabel(
  commandBus: CommandBus,
  input: ClaimSetReturnLabelInput,
  ctx: CommandRuntimeContext,
  translate: ActionRouteContext['translate'],
): Promise<ReturnLabelCreatedResponse> {
  const { result } = await commandBus.execute<ClaimSetReturnLabelInput, ReturnLabelCommandResult>(
    'warranty_claims.claim.set_return_label',
    { input, ctx },
  )
  if (!result) throw new CrudHttpError(400, { error: translate('warranty_claims.errors.save_failed', 'Failed to save warranty claim.') })
  return {
    status: 'created',
    labelUrl: result.labelUrl,
    trackingNumber: result.trackingNumber,
    carrier: result.carrier,
  }
}

export function firstTranslatableIssueKey(err: z.ZodError): string {
  const keyed = err.issues.find(
    (issue) => typeof issue.message === 'string' && issue.message.startsWith('warranty_claims.'),
  )?.message
  return keyed ?? 'warranty_claims.errors.invalidInput'
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const context = await resolveActionContext(req, translate)
    const requestInput = toReturnLabelRequest(toRecord(await readJsonSafe(req, {})))
    const guarded = await runGuard(req, context, requestInput)
    if (!guarded.ok) {
      return guarded.response
    }
    const guardedInput = guarded.modifiedPayload ? toReturnLabelRequest(guarded.modifiedPayload) : requestInput
    const idempotencyKey = resolveRequestIdempotencyKey(req, guardedInput.idempotencyKey, translate)
    const commandBus = context.ctx.container.resolve('commandBus') as CommandBus

    if (isManualRequest(guardedInput)) {
      if (idempotencyKey) {
        throw new CrudHttpError(400, { error: translate('warranty_claims.errors.invalidInput', 'Invalid input') })
      }
      const response = await executeSetReturnLabel(
        commandBus,
        toSetReturnLabelInput(guardedInput, context),
        context.ctx,
        translate,
      )
      await guarded.runAfterSuccess()
      return NextResponse.json(response)
    }

    const provider = context.ctx.container.resolve<WarrantyReturnLabelProvider>('warrantyReturnLabelProvider')
    const expectedUpdatedAt = resolveExpectedUpdatedAt(req, guardedInput.updatedAt, translate)
    const scope = { tenantId: context.tenantId, organizationId: context.organizationId }
    const em = (context.ctx.container.resolve('em') as EntityManager).fork()
    const reservation = await reserveOrReplayReturnLabelOperation({
      em,
      ctx: context.ctx,
      scope,
      claimId: guardedInput.claimId,
      idempotencyKey,
      expectedUpdatedAt,
      providerSupportsIdempotency: provider.supportsIdempotency === true,
      translate,
    })

    if (reservation.kind === 'replay') {
      return NextResponse.json(reservation.response)
    }

    let createdPayload: ReturnLabelCreatedPayload
    if (reservation.kind === 'attachOnly') {
      createdPayload = reservation.storedLabel
    } else {
      let providerResult: WarrantyReturnLabelResult | null = null
      try {
        if (reservation.kind === 'recover' && typeof provider.lookupReturnLabel === 'function') {
          const lookedUp = await provider.lookupReturnLabel(
            {
              claim: reservation.claim,
              idempotencyKey: reservation.idempotencyKey,
              operationId: reservation.operationId,
            },
            scope,
            context.ctx.container,
          )
          if (lookedUp.status !== 'notFound') {
            providerResult = lookedUp
          }
        }
        if (!providerResult) {
          providerResult = await provider.createReturnLabel(
            {
              claim: reservation.claim,
              lines: reservation.lines,
              idempotencyKey: reservation.idempotencyKey,
              operationId: reservation.operationId,
            },
            scope,
            context.ctx.container,
          )
        }
      } catch (providerErr) {
        await recordReturnLabelReconciling(em.fork(), {
          operationId: reservation.operationId,
          leaseToken: reservation.leaseToken,
          scope,
          errorCode: 'provider_error',
        }).catch((recordErr) => {
          reportReturnLabelError(recordErr, 'warranty_claims.return_label.reconcile_mark_failed', reservation.operationId)
          logger.error('warranty_claims.return-label.reconcile_mark_failed', {
            operationId: reservation.operationId,
            errorName: recordErr instanceof Error ? recordErr.name : typeof recordErr,
          })
        })
        reportReturnLabelError(providerErr, 'warranty_claims.return_label.provider_failed', reservation.operationId)
        logger.error('warranty_claims.return-label.provider_failed', {
          operationId: reservation.operationId,
          errorCode: 'provider_error',
          errorName: providerErr instanceof Error ? providerErr.name : typeof providerErr,
        })
        throw new CrudHttpError(500, {
          error: translate('warranty_claims.errors.save_failed', 'Failed to save warranty claim.'),
          code: 'warranty_claims.errors.returnLabelProviderError',
          operationId: reservation.operationId,
        })
      }

      if (providerResult.status === 'notConfigured') {
        await recordReturnLabelNotConfigured(em.fork(), {
          operationId: reservation.operationId,
          leaseToken: reservation.leaseToken,
          scope,
        })
        return NextResponse.json({ status: 'notConfigured' })
      }

      createdPayload = {
        labelUrl: providerResult.labelUrl,
        trackingNumber: providerResult.trackingNumber,
        carrier: providerResult.carrier,
        ...(providerResult.externalId ? { externalId: providerResult.externalId } : {}),
      }
    }

    let setLabelInput: ClaimSetReturnLabelInput
    try {
      setLabelInput = toSetReturnLabelInput(
        {
          ...guardedInput,
          labelUrl: createdPayload.labelUrl,
          trackingNumber: createdPayload.trackingNumber,
          carrier: createdPayload.carrier,
        },
        context,
        {
          operationId: reservation.operationId,
          operationLeaseToken: reservation.leaseToken,
          ...(createdPayload.externalId ? { externalLabelId: createdPayload.externalId } : {}),
          expectedUpdatedAt: reservation.expectedUpdatedAt,
        },
      )
      assertProviderLabelUrlHasNoCredentials(setLabelInput.labelUrl ?? undefined)
    } catch (_validationErr) {
      await recordReturnLabelReconciling(em.fork(), {
        operationId: reservation.operationId,
        leaseToken: reservation.leaseToken,
        scope,
        errorCode: 'invalid_provider_result',
      }).catch((recordErr) => {
        reportReturnLabelError(recordErr, 'warranty_claims.return_label.reconcile_mark_failed', reservation.operationId)
        logger.error('warranty_claims.return-label.reconcile_mark_failed', {
          operationId: reservation.operationId,
          errorName: recordErr instanceof Error ? recordErr.name : typeof recordErr,
        })
      })
      throw new CrudHttpError(502, {
        error: translate('warranty_claims.errors.save_failed', 'Failed to save warranty claim.'),
        code: 'warranty_claims.errors.invalidProviderResult',
        operationId: reservation.operationId,
      })
    }

    let response: ReturnLabelCreatedResponse
    try {
      response = await executeSetReturnLabel(commandBus, setLabelInput, context.ctx, translate)
    } catch (persistErr) {
      const errorCode = isCrudHttpError(persistErr) && persistErr.status === 409
        ? 'claim_changed_during_generation'
        : 'persist_failed'
      await recordReturnLabelReconciling(em.fork(), {
        operationId: reservation.operationId,
        leaseToken: reservation.leaseToken,
        scope,
        errorCode,
        label: createdPayload,
      }).catch((recordErr) => {
        reportReturnLabelError(recordErr, 'warranty_claims.return_label.reconcile_mark_failed', reservation.operationId)
        logger.error('warranty_claims.return-label.reconcile_mark_failed', {
          operationId: reservation.operationId,
          errorName: recordErr instanceof Error ? recordErr.name : typeof recordErr,
        })
      })
      throw persistErr
    }
    await guarded.runAfterSuccess()
    return NextResponse.json(response)
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(translateCrudErrorBody(err.body, translate), { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate(firstTranslatableIssueKey(err), 'Invalid input') }, { status: 400 })
    }
    reportReturnLabelError(err, 'warranty_claims.return_label.post_failed')
    logger.error('warranty_claims.return-label.post failed', {
      errorName: err instanceof Error ? err.name : typeof err,
    })
    return NextResponse.json({ error: translate('warranty_claims.errors.save_failed', 'Failed to save warranty claim.') }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Warranty Claims',
  summary: 'Create or record a return label for a warranty claim',
  methods: {
    POST: {
      summary: 'Generate a carrier return label or record manual label details',
      requestBody: { contentType: 'application/json', schema: returnLabelRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Return label created or provider not configured',
          schema: returnLabelResponseSchema,
        },
      ],
    },
  },
}

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { moneyInputSchema } from '@open-mercato/shared/lib/money'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  CREDIT_ADJUST_COMMAND_ID,
  creditAdjustServiceErrorToHttp,
  type CreditAdjustCommandResult,
} from '../../../../../commands/adjustCredit'
import { CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND, invalidAmountError } from '../../../../../commands/creditAccounts'
import {
  customerCreditAdjustRequestSchema,
  type CustomerCreditAdjustCommandInput,
  type CustomerCreditAdjustRequest,
} from '../../../../../data/validators'
import {
  creditAccountNotFound,
  findCreditAccountInScope,
} from '../../../../../lib/creditAccountScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  resolveAuthorizedMultiOrgScope,
} from '../../../../../lib/authorizedOrgScope'

const logger = createLogger('customer_groups')

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customer_groups.credit.adjust'] },
}

type RouteContext = { params: Promise<{ id: string }> | { id: string } }

type Translate = (key: string, fallback?: string) => string

const paramsSchema = z.object({ id: z.string().uuid() })

function parseAdjustBody(body: unknown, translate: Translate): CustomerCreditAdjustRequest {
  const parsed = customerCreditAdjustRequestSchema.safeParse(body)
  if (parsed.success) return parsed.data
  if (parsed.error.issues.some((issue) => issue.path[0] === 'note')) {
    throw new CrudHttpError(400, {
      error: translate('customer_groups.errors.creditAdjustNoteRequired', 'A note is required for every credit adjustment.'),
    })
  }
  throw invalidAmountError(translate)
}

export async function POST(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const params = paramsSchema.safeParse(await context.params)
    if (!params.success) throw creditAccountNotFound(translate)

    const auth = await getAuthFromRequest(req)
    if (!auth) throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })

    const container = await createRequestContainer()
    const rawOrganizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const authorized = await resolveAuthorizedMultiOrgScope({
      container,
      scope: rawOrganizationScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'forbidden',
      rejectAllOrganizationsSelection: true,
    })
    const {
      tenantId,
      scope: organizationScope,
      selectedOrganizationId,
      organizationIds,
      scopedAuth,
    } = authorized
    const rawBody = await readJsonSafe<unknown>(req, {})
    assertExplicitBodyScopeMatches(rawBody, {
      tenantId,
      organizationId: selectedOrganizationId,
      scope: organizationScope,
    })
    const ctx: CommandRuntimeContext = {
      container,
      auth: scopedAuth,
      organizationScope,
      selectedOrganizationId,
      organizationIds,
      request: req,
    }

    const em = (container.resolve('em') as EntityManager).fork()
    const account = await findCreditAccountInScope(em, params.data.id, { tenantId, organizationIds })
    if (!account) throw creditAccountNotFound(translate)

    const body = parseAdjustBody(rawBody, translate)
    const guarded = await runRouteMutationGuards({
      container,
      req,
      auth: { userId: auth.sub, tenantId, organizationId: account.organizationId, organizationScope },
      input: {
        resourceKind: CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND,
        resourceId: account.id,
        operation: 'update',
        mutationPayload: body,
      },
    })
    if (!guarded.ok) return guarded.response
    const adjustment = guarded.modifiedPayload ? parseAdjustBody(guarded.modifiedPayload, translate) : body

    const commandBus = container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<CustomerCreditAdjustCommandInput, CreditAdjustCommandResult>(
      CREDIT_ADJUST_COMMAND_ID,
      {
        input: {
          creditAccountId: account.id,
          amount: adjustment.amount,
          note: adjustment.note,
          idempotencyKey: adjustment.idempotencyKey,
        },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    const response = NextResponse.json({ entry: result.entry })
    if (logEntry?.undoToken && logEntry.id && logEntry.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? CREDIT_ACCOUNT_AUDIT_RESOURCE_KIND,
          resourceId: logEntry.resourceId ?? account.id,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : new Date().toISOString(),
        }),
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    const serviceError = creditAdjustServiceErrorToHttp(err, translate)
    if (serviceError) return NextResponse.json(serviceError.body, { status: serviceError.status })
    logger.error('customer_groups.credit.adjust failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.credit_adjust_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.creditAdjustFailed', 'Failed to post the credit adjustment.') },
      { status: 500 },
    )
  }
}

const adjustEntrySchema = z.object({
  entryId: z.string().uuid(),
  creditAccountId: z.string().uuid(),
  entryType: z.enum(['reserve', 'release', 'settle', 'adjust']),
  amount: moneyInputSchema,
  balanceAfter: moneyInputSchema,
  idempotencyKey: z.string(),
  relatedEntryId: z.string().uuid().nullable(),
  linkedOrderId: z.string().uuid().nullable(),
})

const adjustResponseSchema = z.object({ entry: adjustEntrySchema })

const adjustErrorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Post a manual credit adjustment',
  methods: {
    POST: {
      summary: 'Post a manual credit adjustment',
      description:
        'Appends a signed, non-zero adjust entry to the credit account ledger under the account row lock, through the undoable command customer_groups.credit.adjust. amount is a MoneyInput in the account currency at its precision. Also how a received payment is recorded without a payments integration: post it as a negative adjustment. A request repeated with the same idempotencyKey returns the original entry. Undo appends the inverse entry; nothing is deleted. The x-om-operation header carries the undo token. An account outside the caller\'s organization scope answers 404 with the same body as an unknown id.',
      requestBody: { contentType: 'application/json', schema: customerCreditAdjustRequestSchema },
      responses: [{ status: 200, description: 'The ledger entry (the original entry on a replay)', schema: adjustResponseSchema }],
      errors: [
        { status: 400, description: 'invalid_amount, invalid_buyer, a missing note, or no tenant context', schema: adjustErrorSchema },
        { status: 401, description: 'Unauthorized', schema: adjustErrorSchema },
        { status: 403, description: 'Missing customer_groups.credit.adjust', schema: adjustErrorSchema },
        { status: 404, description: 'Credit account not found', schema: adjustErrorSchema },
        { status: 409, description: 'idempotency_key_mismatch: the key was used with another amount or on another account', schema: adjustErrorSchema },
        { status: 422, description: 'no_account: the account is no longer live', schema: adjustErrorSchema },
        { status: 500, description: 'Unexpected failure', schema: adjustErrorSchema },
      ],
    },
  },
}

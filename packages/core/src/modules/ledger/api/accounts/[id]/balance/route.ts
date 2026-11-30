/**
 * `GET /api/ledger/accounts/:id/balance?asOf=YYYY-MM-DD`.
 *
 * Read-only base-currency balance of one account as of an accounting date
 * (default: the database's current UTC day). Spec:
 * .ai/specs/2026-09-09-general-ledger-account-balances.md, API Contracts.
 *
 * The organization is the one selected for the request
 * (`resolveOrganizationScopeForRequest(...).selectedId`), never the caller's
 * home `auth.orgId`. A request without a single selected organization (e.g.
 * "all organizations") is refused, because a balance belongs to one
 * organization's books.
 *
 * Error bodies carry the spec's machine code in `error` and a localized
 * `message` next to it.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { accountBalanceParamsSchema, accountBalanceQuerySchema } from '../../../../data/validators'
import { getAccountBalance, type AccountBalanceFailure } from '../../../../lib/getAccountBalance'

const logger = createLogger('ledger').child({ component: 'api/accounts/balance' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ledger.reports.view'] },
}

interface RouteContext {
  params: Promise<{ id: string }>
}

type Translate = Awaited<ReturnType<typeof resolveTranslations>>['translate']

const FAILURES: Record<AccountBalanceFailure, { status: number; key: string; fallback: string }> = {
  account_not_found: {
    status: 404,
    key: 'ledger.reports.errors.accountNotFound',
    fallback: 'Account not found.',
  },
  report_future_date_unsupported: {
    status: 422,
    key: 'ledger.reports.errors.futureDateUnsupported',
    fallback: 'Balances cannot be reported for a future date.',
  },
  accounting_policy_unavailable: {
    status: 422,
    key: 'ledger.reports.errors.accountingPolicyUnavailable',
    fallback: 'The balance cannot be reported because the organization has no single base currency configured.',
  },
  report_hierarchy_invalid: {
    status: 503,
    key: 'ledger.reports.errors.hierarchyInvalid',
    fallback: 'The balance is unavailable because the chart of accounts is inconsistent. Contact an accounting administrator.',
  },
}

function errorResponse(status: number, error: string, message: string, details?: unknown) {
  return NextResponse.json({ error, message, ...(details ? { details } : {}) }, { status })
}

function translateIssues(issues: z.core.$ZodIssue[], translate: Translate) {
  return issues.map((issue) => {
    const params = (issue as { params?: Record<string, unknown> }).params
    const key = typeof params?.i18nKey === 'string' ? params.i18nKey : null
    const fallback = typeof params?.i18nFallback === 'string' ? params.i18nFallback : issue.message
    return { path: issue.path, message: key ? translate(key, fallback) : issue.message }
  })
}

export async function GET(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.sub || !auth.tenantId) {
      return errorResponse(401, 'unauthorized', translate('ledger.errors.unauthorized', 'Unauthorized'))
    }

    const params = accountBalanceParamsSchema.safeParse(await context.params)
    const url = new URL(req.url)
    const query = accountBalanceQuerySchema.safeParse({ asOf: url.searchParams.get('asOf') ?? undefined })
    if (!params.success || !query.success) {
      const issues = [...(params.success ? [] : params.error.issues), ...(query.success ? [] : query.error.issues)]
      return errorResponse(
        400,
        'invalid_input',
        translate('ledger.reports.errors.invalidInput', 'The request parameters are not valid.'),
        translateIssues(issues, translate),
      )
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const tenantId = scope.tenantId ?? auth.tenantId
    const organizationId = scope.selectedId
    if (!tenantId || !organizationId) {
      return errorResponse(
        400,
        'organization_required',
        translate('ledger.errors.organizationRequired', 'Organization context is required'),
      )
    }
    if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId)) {
      const failure = FAILURES.account_not_found
      return errorResponse(failure.status, 'account_not_found', translate(failure.key, failure.fallback))
    }

    const em = container.resolve('em') as EntityManager
    const result = await getAccountBalance(em, {
      tenantId,
      organizationId,
      accountId: params.data.id,
      asOf: query.data.asOf,
    })
    if (!result.ok) {
      const failure = FAILURES[result.error]
      return errorResponse(failure.status, result.error, translate(failure.key, failure.fallback))
    }
    return NextResponse.json(result.value)
  } catch (err) {
    logger.error('ledger.accounts.balance failed', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'ledger',
      attributes: { route: 'accounts.balance', errorName: err instanceof Error ? err.name : undefined },
    })
    return errorResponse(500, 'internal_error', translate('ledger.errors.internal', 'Internal server error'))
  }
}

const decimalString = z
  .string()
  .regex(/^-?(0|[1-9]\d*)\.\d{4}$/)
  .describe('Exact base-currency decimal with exactly four fractional digits; never a JSON number')

const balanceResponseSchema = z.object({
  accountId: z.uuid(),
  asOf: z.string().describe('Accounting date (YYYY-MM-DD, UTC) the balance is reported for'),
  balance: decimalString.describe('Balance on the account normal side (debit minus credit for DEBIT-normal accounts, credit minus debit for CREDIT-normal accounts)'),
  currencyId: z.uuid().describe('The organization base currency the amounts are expressed in'),
  currency: z.null().describe('Phase 1: always null'),
  balanceInAccountCurrency: z.null().describe('Phase 1: always null'),
})

const errorBodySchema = z.object({
  error: z.string().describe('Machine-readable error code'),
  message: z.string().describe('Localized explanation'),
  details: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Ledger',
  summary: 'Account balance',
  pathParams: z.object({ id: z.uuid() }),
  methods: {
    GET: {
      summary: 'Get an account balance as of a date',
      description:
        'Returns the base-currency balance of one ledger account from posted journal lines with an accounting date (operationDate) on or before asOf. Amounts are decimal strings with four fractional digits. Scoped to the organization selected for the request. Requires ledger.reports.view.',
      query: accountBalanceQuerySchema,
      responses: [{ status: 200, description: 'Account balance', schema: balanceResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid account id or asOf (invalid_input), or no single selected organization (organization_required)', schema: errorBodySchema },
        { status: 401, description: 'Unauthorized', schema: errorBodySchema },
        { status: 403, description: 'Missing ledger.reports.view' },
        { status: 404, description: 'No live account with that id in the selected organization (account_not_found)', schema: errorBodySchema },
        { status: 422, description: 'asOf after the current UTC day (report_future_date_unsupported) or no single base currency (accounting_policy_unavailable)', schema: errorBodySchema },
        { status: 503, description: 'The account type of the account is missing (report_hierarchy_invalid)', schema: errorBodySchema },
      ],
    },
  },
}

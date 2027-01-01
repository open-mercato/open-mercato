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
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { accountBalanceParamsSchema, accountBalanceQuerySchema } from '../../../../data/validators'
import {
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  throwIfSelectionRejected,
} from '../../../../lib/authorizedOrgScope'
import { getAccountBalance, type AccountBalanceFailure } from '../../../../lib/getAccountBalance'
import {
  SHARED_REPORT_FAILURES,
  invalidReportInputResponse,
  reportMoneySchema,
  reportErrorBodySchema,
  reportErrorResponse,
  reportFailureResponse,
  type ReportFailureSpec,
} from '../../../../lib/reportHttp'

const logger = createLogger('ledger').child({ component: 'api/accounts/balance' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ledger.reports.view'] },
}

interface RouteContext {
  params: Promise<{ id: string }>
}

const FAILURES: Record<AccountBalanceFailure, ReportFailureSpec> = {
  account_not_found: {
    status: 404,
    key: 'ledger.reports.errors.accountNotFound',
    fallback: 'Account not found.',
  },
  ...SHARED_REPORT_FAILURES,
}

export async function GET(req: Request, context: RouteContext) {
  const { translate } = await resolveTranslations()
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      return reportErrorResponse(401, 'unauthorized', translate('ledger.errors.unauthorized', 'Unauthorized'))
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    throwIfSelectionRejected(scope, req, translate, { bodyMode: 'report' })
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      return reportErrorResponse(403, 'forbidden', translate('api.errors.forbidden', 'Forbidden'))
    }
    if (!scope || isUnresolvedScopeSentinel(scope)) {
      return NextResponse.json(
        {
          error: 'organization_required',
          code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
          message: translate('ledger.errors.organizationRequired', 'Organization context is required'),
        },
        { status: 400 },
      )
    }
    const tenantId = assertAuthorizedTenantId(scope, auth, translate)
    const organizationId = normalizeScopeId(scope.selectedId)
    if (isAllOrganizationsCookieSelected(req) || !organizationId) {
      return NextResponse.json(
        {
          error: 'organization_required',
          code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
          message: translate('ledger.errors.organizationRequired', 'Organization context is required'),
        },
        { status: 400 },
      )
    }
    if (!isOrganizationAllowedByScope(scope, organizationId)) {
      return reportFailureResponse('account_not_found', FAILURES.account_not_found, translate)
    }

    const params = accountBalanceParamsSchema.safeParse(await context.params)
    const url = new URL(req.url)
    const query = accountBalanceQuerySchema.safeParse({ asOf: url.searchParams.get('asOf') ?? undefined })
    if (!params.success || !query.success) {
      const issues = [...(params.success ? [] : params.error.issues), ...(query.success ? [] : query.error.issues)]
      return invalidReportInputResponse(issues, translate)
    }

    const result = await getAccountBalance(container, {
      tenantId,
      organizationId,
      accountId: params.data.id,
      asOf: query.data.asOf,
    })
    if (!result.ok) {
      return reportFailureResponse(result.error, FAILURES[result.error], translate)
    }
    return NextResponse.json(result.value)
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('ledger.accounts.balance failed', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'ledger',
      code: 'ledger.account_balance_failed',
      attributes: { route: 'accounts.balance', errorName: err instanceof Error ? err.name : undefined },
    })
    return reportErrorResponse(500, 'internal_error', translate('ledger.errors.internal', 'Internal server error'))
  }
}

const balanceResponseSchema = z.object({
  accountId: z.uuid(),
  asOf: z.string().describe('Accounting date (YYYY-MM-DD, UTC) the balance is reported for'),
  balance: reportMoneySchema.describe('Balance on the account normal side (debit minus credit for DEBIT-normal accounts, credit minus debit for CREDIT-normal accounts)'),
  currencyId: z.uuid().describe('The organization base currency the amounts are expressed in'),
  currency: z.null().describe('Phase 1: always null'),
  balanceInAccountCurrency: z.null().describe('Phase 1: always null'),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Ledger',
  summary: 'Account balance',
  pathParams: z.object({ id: z.uuid() }),
  methods: {
    GET: {
      summary: 'Get an account balance as of a date',
      description:
        'Returns the base-currency balance of one ledger account from posted journal lines with an accounting date (operationDate) on or before asOf. Each amount includes currencyCode and an exact decimal amount with four fractional digits. Scoped to the organization selected for the request. Requires ledger.reports.view.',
      query: accountBalanceQuerySchema,
      responses: [{ status: 200, description: 'Account balance', schema: balanceResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid account id or asOf (invalid_input), or no single selected organization (organization_required)', schema: reportErrorBodySchema },
        { status: 401, description: 'Unauthorized', schema: reportErrorBodySchema },
        { status: 403, description: 'Missing ledger.reports.view' },
        { status: 404, description: 'No live account with that id in the selected organization (account_not_found)', schema: reportErrorBodySchema },
        { status: 422, description: 'asOf after the current UTC day (report_future_date_unsupported) or no single base currency (accounting_policy_unavailable)', schema: reportErrorBodySchema },
        { status: 503, description: 'Reports not activated for the organization: its account creation does not yet require Idempotency-Key (reporting_not_activated), or the account type of the account is missing (report_hierarchy_invalid)', schema: reportErrorBodySchema },
      ],
    },
  },
}

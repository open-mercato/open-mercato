/**
 * `GET /api/ledger/reports/trial-balance?periodId=&page=&pageSize=&reportVersion=`.
 *
 * Phase 1 trial balance (zestawienie obrotów i sald) of the organization
 * selected for the request (`resolveOrganizationScopeForRequest(...).selectedId`,
 * never `auth.orgId`). Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md,
 * "Phase 1 reporting pilot" and API Contracts.
 *
 * Page one returns `reportVersion`; every later page must send it back.
 * When anything the report shows has changed since page one the route answers
 * `409 report_changed` without rows or totals and the client restarts from
 * page one (see lib/reportContinuationToken.ts for what is and is not detected).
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
import { trialBalanceQuerySchema } from '../../../data/validators'
import {
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  throwIfSelectionRejected,
} from '../../../lib/authorizedOrgScope'
import { getTrialBalance, type TrialBalanceFailure } from '../../../lib/getTrialBalance'
import {
  SHARED_REPORT_FAILURES,
  invalidReportInputResponse,
  reportMoneySchema,
  reportErrorBodySchema,
  reportErrorResponse,
  reportFailureResponse,
  type ReportFailureSpec,
} from '../../../lib/reportHttp'

const logger = createLogger('ledger').child({ component: 'api/reports/trial-balance' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ledger.reports.view'] },
}

const FAILURES: Record<TrialBalanceFailure, ReportFailureSpec> = {
  ...SHARED_REPORT_FAILURES,
  period_not_found: {
    status: 404,
    key: 'ledger.reports.errors.periodNotFound',
    fallback: 'Fiscal period not found.',
  },
  fiscal_year_unavailable: {
    status: 422,
    key: 'ledger.reports.trialBalance.errors.fiscalYearUnavailable',
    fallback: 'The fiscal year of this period cannot be determined from the fiscal periods. Contact an accounting administrator.',
  },
  go_live_reporting_unsupported: {
    status: 422,
    key: 'ledger.reports.trialBalance.errors.goLiveReportingUnsupported',
    fallback: 'This period starts on or before the first posting of the organization and cannot be reported. Choose a later period.',
  },
  report_changed: {
    status: 409,
    key: 'ledger.reports.trialBalance.errors.reportChanged',
    fallback: 'The report has changed since the first page was loaded. Restart it from the first page.',
  },
}

export async function GET(req: Request) {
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
      return reportFailureResponse('period_not_found', FAILURES.period_not_found, translate)
    }

    const url = new URL(req.url)
    const query = trialBalanceQuerySchema.safeParse({
      periodId: url.searchParams.get('periodId') ?? '',
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
      reportVersion: url.searchParams.get('reportVersion') ?? undefined,
    })
    if (!query.success) return invalidReportInputResponse(query.error.issues, translate)

    const result = await getTrialBalance(container, {
      tenantId,
      organizationId,
      principal: auth.sub,
      periodId: query.data.periodId,
      page: query.data.page,
      pageSize: query.data.pageSize,
      reportVersion: query.data.reportVersion,
    })
    if (!result.ok) return reportFailureResponse(result.error, FAILURES[result.error], translate)
    return NextResponse.json(result.value)
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('ledger.reports.trial_balance failed', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'ledger',
      code: 'ledger.trial_balance_failed',
      attributes: { route: 'reports.trial-balance', errorName: err instanceof Error ? err.name : undefined },
    })
    return reportErrorResponse(500, 'internal_error', translate('ledger.errors.internal', 'Internal server error'))
  }
}

const queryDocSchema = z.object({
  periodId: z.uuid().describe('Fiscal period to report'),
  page: z.number().int().min(1).optional().describe('Default 1'),
  pageSize: z.number().int().min(1).max(100).optional().describe('Default 100, max 100'),
  reportVersion: z.string().max(2048).optional().describe('Required when page > 1: the reportVersion returned with page one'),
})

const rowSchema = z.object({
  rowKind: z.enum(['type', 'account']).describe('type = summary of an account type; account = analytical account of that type'),
  accountTypeId: z.uuid(),
  accountTypeNumber: z.string(),
  accountId: z.uuid().nullable().describe('Null on a type row'),
  accountNumber: z.string().nullable().describe('Null on a type row'),
  description: z.string().nullable().describe('Type name on a type row, account description on an account row'),
  normalBalance: z.enum(['DEBIT', 'CREDIT']),
  parentAccountId: z.null().describe('Phase 1: always null; parent accounts are Phase 2'),
  openingBalance: reportMoneySchema,
  periodDebit: reportMoneySchema,
  periodCredit: reportMoneySchema,
  ytdDebit: reportMoneySchema,
  ytdCredit: reportMoneySchema,
  closingBalance: reportMoneySchema,
})

const responseSchema = z.object({
  periodId: z.uuid(),
  periodStart: z.string(),
  periodEnd: z.string(),
  fiscalYearStart: z.string(),
  fiscalYearEnd: z.string(),
  goLiveDate: z.string().describe('First accounting date with a posting in the organization'),
  currencyId: z.uuid().describe('Organization base currency of every amount'),
  reportVersion: z.string().describe('Opaque continuation token; send it with every later page'),
  zeroSumCheck: z.boolean().describe('Journal debits equal credits for the opening, the period and the year to date'),
  totals: z.object({
    periodDebit: reportMoneySchema,
    periodCredit: reportMoneySchema,
    ytdDebit: reportMoneySchema,
    ytdCredit: reportMoneySchema,
  }).describe('Computed directly from the journal, independent of the rows and of pagination'),
  rows: z.array(rowSchema),
  page: z.number(),
  pageSize: z.number(),
  total: z.number(),
  totalPages: z.number(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Ledger',
  summary: 'Trial balance',
  methods: {
    GET: {
      summary: 'Get the trial balance of a fiscal period',
      description:
        'Returns opening balance, period turnover, year-to-date turnover and closing balance per account type and analytical account of the selected organization, from posted journal lines by accounting date. Each amount includes currencyCode and an exact decimal amount with four fractional digits in the base currency. Paginated; pages after the first need reportVersion. Requires ledger.reports.view.',
      query: queryDocSchema,
      responses: [{ status: 200, description: 'Trial balance page', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Invalid periodId, page, pageSize or reportVersion, missing reportVersion after page one (invalid_input), or no single selected organization (organization_required)', schema: reportErrorBodySchema },
        { status: 401, description: 'Unauthorized', schema: reportErrorBodySchema },
        { status: 403, description: 'Missing ledger.reports.view' },
        { status: 404, description: 'No live fiscal period with that id in the selected organization (period_not_found)', schema: reportErrorBodySchema },
        { status: 409, description: 'The report changed since page one, or the version is invalid, expired or foreign (report_changed); restart from page one', schema: reportErrorBodySchema },
        { status: 422, description: 'Period ends after the current UTC day (report_future_date_unsupported), no single base currency (accounting_policy_unavailable), fiscal year cannot be determined (fiscal_year_unavailable), or the period starts on or before the first posting (go_live_reporting_unsupported)', schema: reportErrorBodySchema },
        { status: 503, description: 'Reports not activated for the organization: its account creation does not yet require Idempotency-Key (reporting_not_activated), or postings on an account or type missing from the chart (report_hierarchy_invalid)', schema: reportErrorBodySchema },
      ],
    },
  },
}

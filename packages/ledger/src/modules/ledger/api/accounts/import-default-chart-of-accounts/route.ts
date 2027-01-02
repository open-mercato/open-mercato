/**
 * `POST /api/ledger/accounts/import-default-chart-of-accounts`.
 *
 * Bulk-importing the hardcoded Phase 1 template
 * (`ledger.importDefaultChartOfAccounts`) is not a field-level CRUD edit
 * on a single `LedgerAccount`/`LedgerAccountType` row, so — same as
 * `api/fiscal-periods/[id]/lock/route.ts` — this is a thin custom write
 * route rather than a `makeCrudRoute` action, wired through the shared
 * mutation-guard registry (`route-mutation-guard.ts`). Resolves the
 * spec's own "Open validation point for implementation" (API Contracts,
 * `2026-09-15-default-chart-of-accounts.md`): the existing
 * `backend/ledger/accounts/page.tsx` does not have client-side
 * `commandBus` access (it calls the `/api/ledger/accounts` REST routes,
 * same as every other backend page in this module) and no generic
 * "run this command" endpoint exists elsewhere in the codebase, so one
 * new thin route is needed, following the `fiscal-periods` lock route's
 * precedent exactly.
 *
 * Gated by `ledger.accounts.manage` — the same feature the accounts
 * CRUD route's own POST/PUT/DELETE already require; there is no
 * separate "import" grant in this module's `acl.ts`. The command itself
 * enforces the empty-chart-of-accounts precondition, so this route's
 * only job is auth, scope, the mutation guard, and turning the
 * command's refusal into a response body.
 */

import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import {
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  resolveSelectedOrganizationIds,
  throwIfSelectionRejected,
} from '../../../lib/authorizedOrgScope'
import { chartImportResponse } from '../../../lib/defaultChartOfAccountsCounts'
import { withIdempotencyKey } from '../../../lib/idempotencyHttp'
import type {
  ImportDefaultChartOfAccountsInput,
  ImportDefaultChartOfAccountsResult,
} from '../../../commands/importDefaultChartOfAccounts'

const logger = createLogger('ledger').child({ component: 'api/accounts/import-default-chart-of-accounts' })

const IMPORT_FEATURE = 'ledger.accounts.manage'
// Matches the command's own `buildLog().resourceKind` (see
// `commands/importDefaultChartOfAccounts.ts`) rather than the regular
// per-entity `ledger.ledger_account` / `ledger.ledger_account_type`
// resource kinds — this action creates rows of both entity types in one
// call, so it is guarded as its own distinct resource kind rather than
// being folded into either entity's own guard set.
const RESOURCE_KIND = 'ledger.chart_of_accounts_import'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [IMPORT_FEATURE] },
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      return NextResponse.json({ error: translate('ledger.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }

    // The import writes a whole chart into exactly one organization, so it
    // needs an explicit, valid selection. Unlike this module's other routes it
    // does not fall back to the caller's home `auth.orgId`: with "All
    // organizations" selected (or a super admin with no selection)
    // `selectedId` is null, and importing into the home organization would
    // write somewhere the user did not choose. Same refusal shape as
    // `catalog/api/products/bulk-create`.
    const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    throwIfSelectionRejected(organizationScope, req, translate, {
      messageKey: 'ledger.errors.importOrganizationSelectionUnavailable',
      messageFallback: 'Your selected organization is no longer available. Select an organization and try again.',
    })
    if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
      throw forbidden()
    }
    if (!organizationScope || isUnresolvedScopeSentinel(organizationScope)) {
      return NextResponse.json(
        {
          error: translate(
            'ledger.errors.importRequiresSingleOrganization',
            'Select a single organization before importing the default chart of accounts.',
          ),
          code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
        },
        { status: 422 },
      )
    }
    const tenantId = assertAuthorizedTenantId(organizationScope, auth, translate)
    const organizationId = normalizeScopeId(organizationScope.selectedId)
    if (isAllOrganizationsCookieSelected(req) || !organizationId) {
      return NextResponse.json(
        {
          error: translate(
            'ledger.errors.importRequiresSingleOrganization',
            'Select a single organization before importing the default chart of accounts.',
          ),
          code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
        },
        { status: 422 },
      )
    }
    if (!isOrganizationAllowedByScope(organizationScope, organizationId)) {
      throw forbidden()
    }
    const scopedAuth = { ...auth, tenantId, orgId: organizationId }
    const organizationIds = resolveSelectedOrganizationIds(organizationScope, organizationId)

    const ctx = {
      container,
      auth: scopedAuth,
      organizationScope,
      selectedOrganizationId: organizationId,
      organizationIds,
      request: req,
    }

    return await withIdempotencyKey(req, {
      operation: 'ledger.accounts.import_default_chart',
      ctx,
      handle: async () => {
        try {
          const guardResult = await runRouteMutationGuards({
            container,
            req,
            auth: { userId: scopedAuth.sub, tenantId, organizationId },
            input: {
              resourceKind: RESOURCE_KIND,
              resourceId: null,
              operation: 'create',
              mutationPayload: { organizationId, tenantId },
            },
          })
          if (!guardResult.ok) return guardResult.response

          const commandBus = container.resolve('commandBus') as CommandBus
          const { result } = await commandBus.execute<ImportDefaultChartOfAccountsInput, ImportDefaultChartOfAccountsResult>(
            'ledger.importDefaultChartOfAccounts',
            { input: { organizationId, tenantId }, ctx },
          )
          await guardResult.runAfterSuccess()
          return NextResponse.json(chartImportResponse(result.createdAccountTypeIds.length, result.createdAccountIds.length))
        } catch (error) {
          if (isCrudHttpError(error)) return buildCrudErrorResponse(error)
          const rejection = getCommandInterceptorHttpRejection(error)
          if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
          throw error
        }
      },
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('ledger.accounts.import_default_chart_of_accounts failed', { err })
    // Same reporting as this module's other custom write routes
    // (`api/fiscal-periods/generate`, `.../lock`), plus a `module.reason` code
    // so the backends group these failures (error-reporting policy).
    getTelemetryRuntime()?.reportError(err, {
      module: 'ledger',
      code: 'ledger.chart_of_accounts_import_failed',
      attributes: { route: 'accounts.import-default-chart-of-accounts', errorName: err instanceof Error ? err.name : undefined },
    })
    return NextResponse.json({ error: translate('ledger.errors.internal', 'Internal server error') }, { status: 500 })
  }
}

const importResponseSchema = z.object({
  ok: z.literal(true),
  createdAccountTypeCount: z.number().int().min(0),
  createdAccountCount: z.number().int().min(0),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Ledger',
  summary: 'Import the default Polish chart-of-accounts template',
  methods: {
    POST: {
      summary: 'Import the default Polish chart-of-accounts template',
      description:
        'Imports the default Polish chart into an empty organization in one transaction. Requires ledger.accounts.manage. Send the same Idempotency-Key on retries to recover the original response. GET /api/ledger/idempotency provides the epoch, date and whether keys are required.',
      responses: [{ status: 200, description: 'Template imported', schema: importResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid idempotency key or scope' },
        { status: 428, description: 'An Idempotency-Key header is required' },
        { status: 503, description: 'An earlier attempt is still pending' },
        { status: 422, description: 'No single organization selected ("All organizations"), or the selected organization is no longer available' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Missing ledger.accounts.manage' },
        { status: 409, description: 'Chart of accounts already has account types and/or accounts, or a concurrent import won the race' },
      ],
    },
  },
}

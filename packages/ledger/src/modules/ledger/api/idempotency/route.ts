/**
 * `GET /api/ledger/idempotency` — what an account-create client needs to mint
 * an `Idempotency-Key` for the selected organization: the scope's current
 * epoch, today's UTC issue date, whether keys are required, and the replay
 * window and issue horizon. Spec: "Approved account-create migration" (the
 * client reads the current scope epoch before generating a key).
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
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
import {
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  throwIfSelectionRejected,
} from '../../lib/authorizedOrgScope'
import { readScopeState } from '../../lib/scopeState'
import { readSnapshotUtcDay } from '../../lib/accountBalances'
import { IDEMPOTENCY_ISSUE_HORIZON_DAYS, IDEMPOTENCY_REPLAY_WINDOW_HOURS } from '../../lib/idempotency'
import { reportErrorBodySchema, reportErrorResponse } from '../../lib/reportHttp'

const logger = createLogger('ledger').child({ component: 'api/idempotency' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['ledger.accounts.manage'] },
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
      return reportErrorResponse(403, 'forbidden', translate('api.errors.forbidden', 'Forbidden'))
    }
    const em = container.resolve('em') as EntityManager
    const { state, issueDate } = await em.fork().transactional(async (tem) => ({
      state: await readScopeState(tem as EntityManager, { tenantId, organizationId }),
      issueDate: await readSnapshotUtcDay(tem as EntityManager),
    }))
    return NextResponse.json({
      epoch: state.idempotencyEpoch,
      issueDate,
      keyRequired: state.idempotencyKeyRequired,
      replayWindowHours: IDEMPOTENCY_REPLAY_WINDOW_HOURS,
      issueHorizonDays: IDEMPOTENCY_ISSUE_HORIZON_DAYS,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('ledger.idempotency failed', { err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'ledger',
      code: 'ledger.idempotency_params_failed',
      attributes: { route: 'idempotency', errorName: err instanceof Error ? err.name : undefined },
    })
    return reportErrorResponse(500, 'internal_error', translate('ledger.errors.internal', 'Internal server error'))
  }
}

const responseSchema = z.object({
  epoch: z.string().describe('Current idempotency epoch of the organization (first segment of the key)'),
  issueDate: z.string().describe('Today (UTC) as YYYY-MM-DD (second segment of the key)'),
  keyRequired: z.boolean().describe('True once the organization requires Idempotency-Key on account creates; also enables the reports'),
  replayWindowHours: z.number(),
  issueHorizonDays: z.number(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Ledger',
  summary: 'Idempotency key parameters',
  methods: {
    GET: {
      summary: 'Get the parameters for minting an account-create Idempotency-Key',
      description:
        'Returns the selected organization\'s current idempotency epoch and today\'s issue date. A key is `<epoch>.<issueDate>.<random>` with at least 128 random bits (22+ base64url characters). Save the key with the create intent before sending and reuse it on every retry. Requires ledger.accounts.manage.',
      responses: [{ status: 200, description: 'Key parameters', schema: responseSchema }],
      errors: [
        { status: 400, description: 'No single selected organization (organization_required)', schema: reportErrorBodySchema },
        { status: 401, description: 'Unauthorized', schema: reportErrorBodySchema },
        { status: 403, description: 'Missing ledger.accounts.manage' },
      ],
    },
  },
}

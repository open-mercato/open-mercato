/**
 * `GET /api/ledger/idempotency` — what an account-create client needs to mint
 * an `Idempotency-Key` for the selected organization: the scope's current
 * epoch, today's UTC issue date, whether keys are required, and the replay
 * window and issue horizon. Spec: "Approved account-create migration" (the
 * client reads the current scope epoch before generating a key).
 *
 * Also used by the manual journal entry form (one key per posting attempt), so
 * either ledger.accounts.manage or ledger.entries.post may read it; the route
 * metadata only requires a session and the handler checks the two features.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { readScopeState } from '../../lib/scopeState'
import { readSnapshotUtcDay } from '../../lib/accountBalances'
import { IDEMPOTENCY_ISSUE_HORIZON_DAYS, IDEMPOTENCY_REPLAY_WINDOW_HOURS } from '../../lib/idempotency'
import { reportErrorBodySchema, reportErrorResponse } from '../../lib/reportHttp'

const logger = createLogger('ledger').child({ component: 'api/idempotency' })

export const metadata = {
  GET: { requireAuth: true },
}

const IDEMPOTENCY_PARAMETER_FEATURES = ['ledger.accounts.manage', 'ledger.entries.post'] as const

async function canMintKeys(
  rbac: RbacService,
  userId: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<boolean> {
  for (const feature of IDEMPOTENCY_PARAMETER_FEATURES) {
    if (await rbac.userHasAllFeatures(userId, [feature], scope)) return true
  }
  return false
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.sub || !auth.tenantId) {
      return reportErrorResponse(401, 'unauthorized', translate('ledger.errors.unauthorized', 'Unauthorized'))
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const tenantId = scope.tenantId ?? auth.tenantId
    const organizationId = scope.selectedId
    const rbac = container.resolve('rbacService') as RbacService
    if (tenantId && !(await canMintKeys(rbac, auth.sub, { tenantId, organizationId: organizationId ?? null }))) {
      return reportErrorResponse(403, 'forbidden', translate('ledger.errors.forbidden', 'You do not have permission to perform this action.'))
    }
    if (!tenantId || !organizationId || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId))) {
      return reportErrorResponse(400, 'organization_required', translate('ledger.errors.organizationRequired', 'Organization context is required'))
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
      summary: 'Get the parameters for minting an Idempotency-Key (account create, manual journal entry)',
      description:
        'Returns the selected organization\'s current idempotency epoch and today\'s issue date. A key is `<epoch>.<issueDate>.<random>` with at least 128 random bits (22+ base64url characters). Save the key with the create intent before sending and reuse it on every retry. Requires ledger.accounts.manage or ledger.entries.post.',
      responses: [{ status: 200, description: 'Key parameters', schema: responseSchema }],
      errors: [
        { status: 400, description: 'No single selected organization (organization_required)', schema: reportErrorBodySchema },
        { status: 401, description: 'Unauthorized', schema: reportErrorBodySchema },
        { status: 403, description: 'Neither ledger.accounts.manage nor ledger.entries.post (forbidden)', schema: reportErrorBodySchema },
      ],
    },
  },
}

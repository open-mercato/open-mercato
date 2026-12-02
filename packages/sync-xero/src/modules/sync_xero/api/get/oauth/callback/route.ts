import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  consumeOAuthStateOnce,
  OAuthStateError,
  verifyOAuthState,
  type OAuthStateConsumeStore,
  type OAuthStatePayload,
} from '@open-mercato/core/modules/communication_channels/lib/oauth-state'
import { createCredentialsService, type CredentialsService } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { exchangeAuthorizationCode } from '@open-mercato/core/modules/integrations/lib/oauth/authorization'
import { OAuthGrantError } from '@open-mercato/core/modules/integrations/lib/oauth/descriptor'
import type { IntegrationOAuthGrantService, OAuthGrantInspection } from '@open-mercato/core/modules/integrations/lib/oauth/grant-service'
import { resolveOAuthRedirectUri } from '@open-mercato/core/modules/integrations/lib/oauth/redirect'
import { createXeroApiClient } from '../../../../lib/api-client'
import { readXeroClientConfiguration } from '../../../../lib/client-config'
import { withXeroConnectionLock } from '../../../../lib/connection-lock'
import {
  XERO_CALLBACK_PATH,
  XERO_CALLBACK_RESULTS,
  XERO_CONNECT_TAB_ID,
  XERO_GRANT_RESOURCE_ID,
  XERO_GRANT_RESOURCE_KIND,
  XERO_INTEGRATION_ID,
  XERO_PROVIDER_KEY,
  XERO_RESULT_QUERY_PARAM,
  XERO_SCOPES,
  XERO_TAB_PATH,
  type XeroCallbackResult,
} from '../../../../lib/constants'
import { createXeroDescriptor } from '../../../../lib/descriptor'
import { resolveXeroEndpoints } from '../../../../lib/endpoints'
import { grantActionGuardPayloadSchema, readGuardedPayload } from '../../../../lib/guarded-payload'
import { autoSelectOrganisation, hasXeroSyncHistory, xeroProviderDataGuardPayload } from '../../../../lib/organisation'
import { buildXeroGrantOwner, type XeroScope } from '../../../../lib/owner'
import { ensureXeroFieldDefinitionsAfterSave } from '../../../../lib/field-definitions'
import { ensureDefaultSchedules } from '../../../../lib/schedules'
import { CREDENTIALS_MANAGE_FEATURE, userHoldsFeatures, type XeroHandlerContext } from '../../../../lib/route-auth'
import { clearXeroStateCookie, readXeroStateCookie } from '../../../../lib/state-cookie'
import { XERO_OPENAPI_TAG } from '../../../openapi'

export const metadata = {
  path: '/sync_xero/oauth/callback',
  GET: { requireAuth: true },
}

const callbackStateExtraSchema = z.strictObject({
  codeVerifier: z.string().min(43),
  replaceUnreadable: z.boolean().optional(),
})

const KNOWN_RESULTS: ReadonlySet<string> = new Set(XERO_CALLBACK_RESULTS)

function toCallbackResult(code: string): XeroCallbackResult {
  return KNOWN_RESULTS.has(code) ? (code as XeroCallbackResult) : 'connect_failed'
}

function reportCallbackError(error: unknown, code: string): void {
  getTelemetryRuntime()?.reportError(error, { module: 'sync_xero', code })
}

const REVOCATION_IN_FLIGHT_MS = 60_000

/**
 * A Disconnect interrupts the Connect when its revoke from the last minute is still pending, or when
 * it happened after this callback started the code exchange: Xero may already have revoked the
 * tokens the exchange returned, so storing them would show Connected for a dead grant.
 */
function disconnectInterrupts(inspection: OAuthGrantInspection, exchangeStartedAt: Date): boolean {
  if (inspection.status !== 'none' || !inspection.lastDisconnect) return false
  const { at, revocation } = inspection.lastDisconnect
  if (at.getTime() >= exchangeStartedAt.getTime()) return true
  return revocation === 'pending' && Date.now() - at.getTime() < REVOCATION_IN_FLIGHT_MS
}

function redirectToTab(result: XeroCallbackResult): Response {
  const query = new URLSearchParams({ tab: XERO_CONNECT_TAB_ID, [XERO_RESULT_QUERY_PARAM]: result })
  const response = new NextResponse(null, { status: 302, headers: { Location: `${XERO_TAB_PATH}?${query.toString()}` } })
  clearXeroStateCookie(response)
  return response
}

async function verifyState(
  req: Request,
  container: AppContainer,
  userId: string,
  sessionTenantId: string | null,
  stateParam: string,
): Promise<{ payload: OAuthStatePayload; scope: XeroScope; extra: z.infer<typeof callbackStateExtraSchema> } | null> {
  let payload: OAuthStatePayload
  try {
    payload = verifyOAuthState({
      cookie: readXeroStateCookie(req),
      expectedUserId: userId,
      expectedProviderKey: XERO_PROVIDER_KEY,
      expectedState: stateParam,
    })
  } catch (error) {
    if (error instanceof OAuthStateError) return null
    throw error
  }
  if (!payload.organizationId || payload.tenantId !== sessionTenantId) return null
  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  if (!(await userHoldsFeatures(container, userId, [CREDENTIALS_MANAGE_FEATURE], scope))) return null

  let store: OAuthStateConsumeStore
  try {
    store = container.resolve<OAuthStateConsumeStore>('cache')
  } catch (error) {
    reportCallbackError(error, 'sync_xero.oauth_state_store_unavailable')
    return null
  }
  try {
    await consumeOAuthStateOnce(store, payload)
  } catch (error) {
    if (!(error instanceof OAuthStateError && error.code === 'replay')) {
      reportCallbackError(error, 'sync_xero.oauth_state_store_failed')
    }
    return null
  }

  const extra = callbackStateExtraSchema.safeParse(payload.extra)
  if (!extra.success) return null
  return { payload, scope, extra: extra.data }
}

async function completeCallback(req: Request, auth: AuthContext | undefined): Promise<XeroCallbackResult> {
  const url = new URL(req.url)
  const providerError = url.searchParams.get('error')
  if (providerError) return providerError === 'access_denied' ? 'connect_cancelled' : 'connect_failed'
  const code = url.searchParams.get('code')
  const stateParam = url.searchParams.get('state')
  if (!code || !stateParam) return 'connect_state_invalid'

  if (!auth?.sub) return 'connect_state_invalid'
  const container = await createRequestContainer()
  const verified = await verifyState(req, container, auth.sub, auth.tenantId, stateParam)
  if (!verified) return 'connect_state_invalid'
  const { scope, extra } = verified
  const owner = buildXeroGrantOwner(scope)

  const connectPayload = { integrationId: XERO_INTEGRATION_ID, action: 'connect' as const }
  const guard = await runRouteMutationGuards({
    container,
    req,
    auth: { userId: auth.sub, tenantId: scope.tenantId, organizationId: scope.organizationId },
    input: {
      resourceKind: XERO_GRANT_RESOURCE_KIND,
      resourceId: XERO_GRANT_RESOURCE_ID,
      operation: 'custom',
      mutationPayload: connectPayload,
    },
  })
  if (!guard.ok) return 'guard_blocked'
  if (!readGuardedPayload({ guard, payload: connectPayload, schema: grantActionGuardPayloadSchema, fixedKeys: ['integrationId', 'action'] })) {
    return 'guard_blocked'
  }

  const credentialsService = container.resolve<CredentialsService>('integrationCredentialsService')
  const client = await readXeroClientConfiguration(credentialsService, scope)
  if (!client) return 'client_misconfigured'
  const endpoints = await resolveXeroEndpoints({ scope, credentialsService })
  const descriptor = createXeroDescriptor(endpoints)
  const grantService = container.resolve<IntegrationOAuthGrantService>('integrationOAuthGrantService')

  const exchangeStartedAt = new Date()
  const tokenResponse = await exchangeAuthorizationCode(descriptor, client, {
    code,
    redirectUri: resolveOAuthRedirectUri(req, XERO_CALLBACK_PATH),
    codeVerifier: extra.codeVerifier,
  })
  const stored = await withXeroConnectionLock(container, scope, async (lockEm) => {
    const current = await readXeroClientConfiguration(createCredentialsService(lockEm), scope)
    if (!current || current.clientId !== client.clientId || current.clientSecret !== client.clientSecret) {
      return { result: 'connect_client_changed' as const }
    }
    if (disconnectInterrupts(await grantService.inspectGrant(descriptor, owner), exchangeStartedAt)) {
      return { result: 'connect_interrupted' as const }
    }
    const connect = await grantService.completeConnect(descriptor, owner, tokenResponse, {
      clientId: client.clientId,
      requestedScopes: XERO_SCOPES,
      replaceUnreadable: extra.replaceUnreadable === true,
      actorUserId: auth.sub,
    })
    return { result: null, connect }
  })
  if (stored.result) return stored.result
  const connected = stored.connect
  await guard.runAfterSuccess()

  return autoSelectOrganisation({
    client: createXeroApiClient({ grantService, descriptor, owner, endpoints, budget: 'interactive' }),
    grantService,
    descriptor,
    owner,
    connect: connected,
    hasSyncHistory: () => hasXeroSyncHistory(container.resolve<EntityManager>('em'), scope),
    runGuard: (providerData) =>
      runRouteMutationGuards({
        container,
        req,
        auth: { userId: auth.sub, tenantId: scope.tenantId, organizationId: scope.organizationId },
        input: {
          resourceKind: XERO_GRANT_RESOURCE_KIND,
          resourceId: XERO_GRANT_RESOURCE_ID,
          operation: 'update',
          mutationPayload: xeroProviderDataGuardPayload(providerData),
        },
      }),
    actorUserId: auth.sub,
    afterSave: async () => {
      await ensureXeroFieldDefinitionsAfterSave(container, scope)
      await ensureDefaultSchedules({ container, scope, guard: { req, userId: auth.sub } })
    },
    reportFailure: (error) => reportCallbackError(error, 'sync_xero.organisation_auto_select_failed'),
  })
}

export async function GET(req: Request, ctx?: XeroHandlerContext): Promise<Response> {
  let result: XeroCallbackResult
  try {
    result = await completeCallback(req, ctx?.auth)
  } catch (error) {
    if (error instanceof OAuthGrantError) {
      result = toCallbackResult(error.code)
    } else if (error instanceof AdvisoryLockUnavailableError) {
      result = 'connect_persist_failed'
    } else {
      reportCallbackError(error, 'sync_xero.oauth_callback_failed')
      result = 'connect_failed'
    }
  }
  return redirectToTab(result)
}

export const openApi: OpenApiRouteDoc = {
  tag: XERO_OPENAPI_TAG,
  summary: 'Xero OAuth callback',
  methods: {
    GET: {
      summary: 'Complete a Xero Connect',
      description:
        'Xero redirects the browser here. The route verifies and consumes the state, exchanges the code, stores the grant (under the Xero connection lock, and only while the Client ID and Secret used for the exchange are still saved; otherwise connect_client_changed, and not while the revoke of a Disconnect from the last minute is still pending; otherwise connect_interrupted) and, when exactly one eligible Organisation was authorised, selects it. It always redirects to /backend/integrations/sync_xero?tab=xero with xeroResult set to one result code and clears the state cookie; Xero error bodies are never echoed.',
      tags: [XERO_OPENAPI_TAG],
      query: z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional() }),
      responses: [
        {
          status: 302,
          description: `Redirect to the Xero tab; xeroResult is one of ${XERO_CALLBACK_RESULTS.join(', ')}`,
        },
      ],
      errors: [{ status: 401, description: 'No session (the platform requireAuth check)' }],
    },
  },
}

export default GET

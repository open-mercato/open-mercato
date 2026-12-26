import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { Translate } from './accounts'
import { reportUnexpectedRouteError } from './routeRequest'

export type RouteScope = { tenantId: string; organizationId: string }

export type ScopedRouteContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<AuthContext>
  scope: RouteScope
  organizationScope: OrganizationScope | null
  actorId: string
  translate: Translate
}

/**
 * Resolves the caller and the organization the request acts on: the
 * organization selected in the scope switcher (never silently falling back to
 * `auth.orgId` on "All organizations"), under the active tenant scope. Answers
 * 401 without a tenant, 422 `ORGANIZATION_REQUIRED` without an organization and
 * 403 when the organization is outside the caller's organization filter.
 */
export async function resolveScopedRouteContext(req: Request): Promise<ScopedRouteContext> {
  const { translate } = await resolveTranslations()
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('ledger_invoices.errors.unauthorized', 'Unauthorized') })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (organizationScope?.selectionRejected) {
    throw new CrudHttpError(403, { error: translate('ledger_invoices.errors.forbidden', 'Forbidden') })
  }
  const tenantId = organizationScope?.tenantId ?? auth.tenantId
  const organizationId = organizationScope?.selectedId ?? null
  if (!organizationId) {
    throw new CrudHttpError(422, {
      error: translate(
        'ledger_invoices.errors.organizationRequired',
        'Select an organization to manage its sales invoice posting settings.',
      ),
      code: 'ORGANIZATION_REQUIRED',
    })
  }
  const allowed = organizationScope?.filterIds
  if (Array.isArray(allowed) && !allowed.includes(organizationId)) {
    throw new CrudHttpError(403, { error: translate('ledger_invoices.errors.forbidden', 'Forbidden') })
  }
  const actorId =
    (typeof auth.sub === 'string' && auth.sub.trim().length > 0 && auth.sub) ||
    (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0 && auth.keyId) ||
    'system'
  return {
    container,
    auth,
    scope: { tenantId, organizationId },
    organizationScope: organizationScope ?? null,
    actorId,
    translate,
  }
}

export type RouteMessage = { key: string; fallback: string }

export type RouteErrorMessages = {
  busy: RouteMessage
  invalid: RouteMessage
  failureCode: string
}

/**
 * Maps a route failure to a JSON response: a `CrudHttpError` keeps its status
 * and body, a `ZodError` is 400 with the given invalid-request message, an
 * unavailable advisory lock is 503 with the given busy message, anything else
 * is logged, reported to telemetry under the given stable `failureCode` and
 * answered with a translated 500.
 */
export async function routeErrorResponse(err: unknown, label: string, messages: RouteErrorMessages) {
  if (isCrudHttpError(err)) {
    return NextResponse.json(err.body, { status: err.status })
  }
  const { translate } = await resolveTranslations()
  if (err instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate(messages.invalid.key, messages.invalid.fallback), details: err.issues },
      { status: 400 },
    )
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(err)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  if (err instanceof AdvisoryLockUnavailableError) {
    return NextResponse.json({ error: translate(messages.busy.key, messages.busy.fallback) }, { status: 503 })
  }
  reportUnexpectedRouteError(err, label, messages.failureCode)
  return NextResponse.json(
    { error: translate('ledger_invoices.errors.unexpected', 'Internal server error') },
    { status: 500 },
  )
}

import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { SettingsScope } from './moduleConfig'
import { reportUnexpectedRouteError } from './routeRequest'

const SETTINGS_ROUTE_FAILED = 'sales_invoices_gl_posting.settings_route_failed'

type Translate = (key: string, fallback: string) => string

export type SettingsContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  scope: SettingsScope
  organizationScope: OrganizationScope | null
  actorId: string
  translate: Translate
}

/**
 * Resolves the caller and the organization the settings routes act on: the
 * organization selected in the scope switcher (never silently falling back to
 * `auth.orgId` on "All organizations"), under the active tenant scope, which
 * must lie inside the caller's organization filter.
 */
export async function resolveSettingsContext(req: Request): Promise<SettingsContext> {
  const { translate } = await resolveTranslations()
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('sales_invoices_gl_posting.errors.unauthorized', 'Unauthorized') })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (organizationScope?.selectionRejected) {
    throw new CrudHttpError(403, { error: translate('sales_invoices_gl_posting.errors.forbidden', 'Forbidden') })
  }
  const tenantId = organizationScope?.tenantId ?? auth.tenantId
  const organizationId = organizationScope?.selectedId ?? null
  if (!organizationId) {
    throw new CrudHttpError(422, {
      error: translate(
        'sales_invoices_gl_posting.errors.organizationRequired',
        'Select an organization to manage its sales invoice posting settings.',
      ),
      code: 'ORGANIZATION_REQUIRED',
    })
  }
  const allowed = organizationScope?.filterIds
  if (Array.isArray(allowed) && !allowed.includes(organizationId)) {
    throw new CrudHttpError(403, { error: translate('sales_invoices_gl_posting.errors.forbidden', 'Forbidden') })
  }
  const actorId =
    (typeof auth.sub === 'string' && auth.sub.trim().length > 0 && auth.sub) ||
    (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0 && auth.keyId) ||
    'system'
  return {
    container,
    scope: { tenantId, organizationId },
    organizationScope: organizationScope ?? null,
    actorId,
    translate,
  }
}

/**
 * Maps a settings route failure to a JSON response: a `CrudHttpError` keeps
 * its status and body, a `ZodError` is a translated 400, an unavailable
 * advisory lock is a translated 503, and anything else is reported to
 * telemetry and answered with a translated 500.
 */
export async function settingsErrorResponse(err: unknown, label: string) {
  if (isCrudHttpError(err)) {
    return NextResponse.json(err.body, { status: err.status })
  }
  const { translate } = await resolveTranslations()
  if (err instanceof z.ZodError) {
    return NextResponse.json(
      {
        error: translate('sales_invoices_gl_posting.errors.invalidRequest', 'The settings request is invalid.'),
        details: err.issues,
      },
      { status: 400 },
    )
  }
  if (err instanceof AdvisoryLockUnavailableError) {
    return NextResponse.json(
      {
        error: translate(
          'sales_invoices_gl_posting.errors.settingsBusy',
          'The settings are being saved by someone else. Try again.',
        ),
      },
      { status: 503 },
    )
  }
  reportUnexpectedRouteError(err, label, SETTINGS_ROUTE_FAILED)
  return NextResponse.json(
    { error: translate('sales_invoices_gl_posting.errors.unexpected', 'Internal server error') },
    { status: 500 },
  )
}

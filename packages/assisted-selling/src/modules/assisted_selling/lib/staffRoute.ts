import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAssistedSellingOrganizationIds } from './organizationScope'

const logger = createLogger('assisted_selling').child({ component: 'api' })

export type StaffRouteContext = {
  auth?: AuthContext
  params?: Record<string, string | string[] | undefined> | Promise<Record<string, string | string[] | undefined>>
}

export type StaffCaller = {
  container: AppContainer
  auth: NonNullable<AuthContext>
  userId: string
  tenantId: string
  organizationIds: string[] | null
}

/** The staff principal from the dispatcher (`routeCtx.auth`) and its organizations (S9). */
export async function resolveStaffCaller(req: Request, routeCtx: StaffRouteContext | undefined): Promise<StaffCaller> {
  const auth = routeCtx?.auth ?? null
  if (!auth?.sub || !auth.tenantId) {
    throw new CrudHttpError(401, { error: 'assisted_selling.errors.unauthorized' })
  }
  const container = await createRequestContainer()
  const organizationIds = await resolveAssistedSellingOrganizationIds({ container, auth, request: req })
  return { container, auth, userId: auth.sub, tenantId: auth.tenantId, organizationIds }
}

/** A non-uuid `:id` answers `400 invalid_thread_id` (spec §6.1, rev 6.8). */
export async function parseThreadIdParam(routeCtx: StaffRouteContext | undefined): Promise<string> {
  const params = await routeCtx?.params
  const parsed = z.string().uuid().safeParse(params?.id)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: 'assisted_selling.errors.invalid_thread_id', code: 'invalid_thread_id' })
  }
  return parsed.data
}

export async function respondWithStaffRouteError(err: unknown, fallbackKey: string, code: string) {
  const { translate } = await resolveTranslations()
  if (isCrudHttpError(err)) {
    return NextResponse.json(translateCrudErrorBody(err.body, translate), { status: err.status })
  }
  if (err instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate('assisted_selling.errors.invalidInput', 'Invalid input'), issues: err.issues },
      { status: 400 },
    )
  }
  logger.error(`${code} failed`, { err })
  getTelemetryRuntime()?.reportError(err, { module: 'assisted_selling', code })
  return NextResponse.json({ error: translate(fallbackKey) }, { status: 500 })
}

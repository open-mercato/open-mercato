import { NextResponse } from 'next/server'
import { customerPortalAccessKey, type CustomerPortalAccess } from '@open-mercato/core/helpers/customerPortalAccess'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('staff').child({ component: 'lib/portalAccess' })

export function unauthorized() {
  return NextResponse.json({ ok: false, error: 'staff.errors.unauthorized' }, { status: 401 })
}

/** A missing customer link or feature guard must deny access before any staff query. */
export async function authorizeStaffPortalAccess(
  container: AppContainer,
  request: Request,
  feature: string,
  unlinkedCode?: string,
) {
  let session: Awaited<ReturnType<CustomerPortalAccess>>
  try {
    const authenticate = tryResolve<CustomerPortalAccess>(container, customerPortalAccessKey)
    if (!authenticate) return unauthorized()
    session = await authenticate(request)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'staff', code: 'staff.portal_authentication_failed' })
    logger.warn('staff portal could not resolve customer auth', { err: error })
    return unauthorized()
  }
  if (!session?.auth) return unauthorized()
  const { auth, requireFeatures } = session
  const customerId = typeof auth.customerEntityId === 'string' ? auth.customerEntityId.trim() : ''
  if (!customerId) {
    return NextResponse.json(
      { ok: false, error: 'staff.errors.customerAccountNotLinked', ...(unlinkedCode ? { code: unlinkedCode } : {}) },
      { status: 403 },
    )
  }
  if (typeof requireFeatures !== 'function') {
    logger.warn('staff portal feature guard is unavailable', { feature })
    return NextResponse.json({ ok: false, error: 'staff.errors.forbidden' }, { status: 403 })
  }
  try {
    await requireFeatures([feature])
  } catch (error) {
    if (error instanceof Response) return error
    getTelemetryRuntime()?.reportError(error, { module: 'staff', code: 'staff.portal_feature_check_failed' })
    logger.warn('staff portal feature check failed', { err: error, feature })
    return NextResponse.json({ ok: false, error: 'staff.errors.forbidden' }, { status: 403 })
  }
  return { auth, customerId, container, requireFeatures }
}

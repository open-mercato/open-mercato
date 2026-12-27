import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { DashboardScreen } from '@open-mercato/ui/backend/dashboard'
import { EmptyState } from '@open-mercato/ui/backend/EmptyState'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveSupportedLocalesForServerRender } from '@open-mercato/shared/lib/i18n/server-render'
import { resolvePageMiddlewareRedirect } from '@open-mercato/shared/lib/middleware/page-executor'
import { backendMiddlewareEntries } from '@/.mercato/generated/backend-middleware.generated'

export default async function BackendIndex() {
  return runInOwnedRequestScope(renderBackendIndex)
}

async function renderBackendIndex() {
  const { bootstrap } = await import('@/bootstrap')
  bootstrap()
  const auth = await getStaffAuthForServerRender()
  if (!auth) redirect('/api/auth/session/refresh?redirect=/backend')
  let container: Awaited<ReturnType<typeof createRequestContainer>> | null = null
  const ensureContainer = async () => {
    if (!container) {
      container = await createRequestContainer()
    }
    return container
  }
  const middlewareRedirect = await resolvePageMiddlewareRedirect({
    entries: backendMiddlewareEntries,
    context: {
      pathname: '/backend',
      mode: 'backend',
      routeMeta: { requireAuth: true },
      auth,
      ensureContainer,
    },
  })
  if (middlewareRedirect) redirect(middlewareRedirect)

  const dashboardContainer = await ensureContainer()
  const requiredFeatures = ['dashboards.view']
  const { organizationId, scope, allowedOrganizationIds, outsideScope } = await resolveFeatureCheckContext({
    container: dashboardContainer,
    auth,
    request: { cookies: await cookies(), method: 'GET' },
    requiredFeatures,
  })
  const rbac = dashboardContainer.resolve<RbacService>('rbacService')
  const canViewDashboard = !outsideScope
    && !scope.selectionRejected
    && allowedOrganizationIds?.length !== 0
    && await rbac.userHasAllFeatures(auth.sub, requiredFeatures, {
      tenantId: scope.tenantId ?? auth.tenantId ?? null,
      organizationId,
    })

  if (!canViewDashboard) {
    const supportedLocales = await resolveSupportedLocalesForServerRender()
    const { translate } = await resolveTranslations({ supportedLocales })
    return (
      <div className="p-6">
        <EmptyState title={translate('dashboard.title')} description={translate('dashboard.empty.readonly')} />
      </div>
    )
  }

  return <DashboardScreen />
}

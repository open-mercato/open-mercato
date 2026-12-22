import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { redirect } from 'next/navigation'
import { DashboardScreen } from '@open-mercato/ui/backend/dashboard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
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
  return (
    <div className="p-6 space-y-6">
      <DashboardScreen />
    </div>
  )
}

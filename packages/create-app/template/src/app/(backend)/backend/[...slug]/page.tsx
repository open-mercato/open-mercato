import { notFound, redirect } from 'next/navigation'
import { cookies } from 'next/headers'
import Link from 'next/link'
import { findRouteManifestMatch, getBackendRouteManifests, registerBackendRouteManifests } from '@open-mercato/shared/modules/registry'
import { backendRouteFacades } from '@/.mercato/generated/backend-route-shards.generated'
import { bootstrap } from '@/bootstrap'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { ApplyBreadcrumb } from '@open-mercato/ui/backend/AppShell'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveSupportedLocalesForServerRender } from '@open-mercato/shared/lib/i18n/server-render'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { ComponentReplacementHandles, resolveRegisteredComponent } from '@open-mercato/shared/modules/widgets/component-registry'
import type { Metadata } from 'next'
import { resolveLocalizedTitleMetadata } from '@/lib/metadata'
import { resolvePageMiddlewareRedirect } from '@open-mercato/shared/lib/middleware/page-executor'
import { getCrudFormSectionManifest } from '@open-mercato/shared/lib/crud/form-sections/manifest'
import { CrudFormSectionLedgerProvider } from '@open-mercato/ui/backend/injection/crud-form-section-ledger'
import { PageAccessProvider, type PageAccessContextValue } from '@open-mercato/ui/backend/access/PageAccessContext'
import { backendMiddlewareEntries } from '@/.mercato/generated/backend-middleware.generated'

bootstrap()
registerBackendRouteManifests(backendRouteFacades)

type Awaitable<T> = T | Promise<T>

type BackendParams = { params: Awaitable<{ slug?: string[] }> }

async function renderAccessDenied() {
  const supportedLocales = await resolveSupportedLocalesForServerRender()
  const { translate } = await resolveTranslations({ supportedLocales })
  return (
    <AccessDeniedMessage
      label={translate('auth.accessDenied.title', 'Access Denied')}
      description={translate('auth.accessDenied.message', 'You do not have permission to view this page. Please contact your administrator.')}
      action={
        <Link href="/backend" className="text-sm underline hover:opacity-80">
          {translate('auth.accessDenied.dashboard', 'Go to Dashboard')}
        </Link>
      }
    />
  )
}

export async function generateMetadata(props: BackendParams): Promise<Metadata> {
  const params = await props.params
  const pathname = '/backend/' + (params.slug?.join('/') ?? '')
  const match = findRouteManifestMatch(getBackendRouteManifests(), pathname)
  if (!match) {
    return {}
  }

  return resolveLocalizedTitleMetadata({
    title: match.route.title,
    titleKey: match.route.titleKey,
  })
}

export default async function BackendCatchAll(props: BackendParams) {
  return runInOwnedRequestScope(() => renderBackendCatchAll(props))
}

async function renderBackendCatchAll(props: BackendParams) {
  const params = await props.params
  const pathname = '/backend/' + (params.slug?.join('/') ?? '')
  const match = findRouteManifestMatch(getBackendRouteManifests(), pathname)
  if (!match) return notFound()
  let auth: AuthContext = null
  let publishedEffectiveOrganizationId: string | null = null
  let organizationAdjusted = false
  let container: Awaited<ReturnType<typeof createRequestContainer>> | null = null
  const ensureContainer = async () => {
    if (!container) {
      container = await createRequestContainer()
    }
    return container
  }
  if (match.route.requireAuth) {
    auth = await getStaffAuthForServerRender()
    if (!auth) redirect('/api/auth/session/refresh?redirect=' + encodeURIComponent(pathname))
    const required = match.route.requireRoles || []
    if (required.length) {
      const roles = auth.roles || []
      const ok = required.some(r => roles.includes(r))
      if (!ok) return renderAccessDenied()
    }
    const features = match.route.requireFeatures
    const anyFeatures = match.route.requireAnyFeatures
    if ((features && features.length) || (anyFeatures && anyFeatures.length)) {
      const scopeContainer = await ensureContainer()
      const rbac = scopeContainer.resolve('rbacService') as RbacService
      let organizationIdForCheck: string | null = auth.orgId ?? null
      const cookieStore = await cookies()
      const cookieSelected = cookieStore.get(SELECTED_ORGANIZATION_COOKIE)?.value ?? null
      let tenantIdForCheck: string | null = auth.tenantId ?? null
      try {
        const { organizationId, allowedOrganizationIds, scope, outsideScope, adjusted } = await resolveFeatureCheckContext({ container: scopeContainer, auth, selectedId: cookieSelected, requiredFeatures: features })
        organizationIdForCheck = organizationId
        if (typeof (rbac as { resolveEffectiveOrganization?: unknown }).resolveEffectiveOrganization === 'function') {
          publishedEffectiveOrganizationId = organizationId
          organizationAdjusted = adjusted === true
        }
        tenantIdForCheck = scope.tenantId ?? auth.tenantId ?? null
        if (outsideScope || (Array.isArray(allowedOrganizationIds) && allowedOrganizationIds.length === 0)) {
          return renderAccessDenied()
        }
      } catch {
        organizationIdForCheck = auth.orgId ?? null
        tenantIdForCheck = auth.tenantId ?? null
      }
      const featureScope = { tenantId: tenantIdForCheck, organizationId: organizationIdForCheck }
      if (features && features.length) {
        const ok = await rbac.userHasAllFeatures(auth.sub, features, featureScope)
        if (!ok) return renderAccessDenied()
      }
      if (anyFeatures && anyFeatures.length) {
        let matchedAny = false
        for (const feature of anyFeatures) {
          if (await rbac.userHasAllFeatures(auth.sub, [feature], featureScope)) {
            matchedAny = true
            break
          }
        }
        if (!matchedAny) return renderAccessDenied()
      }
    }
  }
  const middlewareRedirect = await resolvePageMiddlewareRedirect({
    entries: backendMiddlewareEntries,
    context: {
      pathname,
      mode: 'backend',
      routeMeta: {
        requireAuth: match.route.requireAuth,
        requireRoles: match.route.requireRoles,
        requireFeatures: match.route.requireFeatures,
        requireAnyFeatures: match.route.requireAnyFeatures,
      },
      auth,
      ensureContainer,
    },
  })
  if (middlewareRedirect) redirect(middlewareRedirect)
  const pageHandle = ComponentReplacementHandles.page(pathname)
  const LoadedComponent = await match.route.load()
  const Component = resolveRegisteredComponent(pageHandle, LoadedComponent)
  const pageAccess: PageAccessContextValue = {
    effectiveOrganizationId: publishedEffectiveOrganizationId,
    requiredFeatures: match.route.requireFeatures ?? [],
    ...(organizationAdjusted ? { adjusted: true } : {}),
    ...(match.route.title ? { pageTitle: match.route.title } : {}),
    ...(match.route.titleKey ? { pageTitleKey: match.route.titleKey } : {}),
  }

  return (
    <CrudFormSectionLedgerProvider value={getCrudFormSectionManifest().ledger}>
      <ApplyBreadcrumb breadcrumb={match.route.breadcrumb} title={match.route.title} titleKey={match.route.titleKey} />
      <PageAccessProvider value={pageAccess}>
        <div data-component-handle={pageHandle}>
          <Component params={match.params} />
        </div>
      </PageAccessProvider>
    </CrudFormSectionLedgerProvider>
  )
}

export const dynamic = 'force-dynamic'

import { notFound, redirect } from 'next/navigation'
import { headers } from 'next/headers'
import Link from 'next/link'
import { findRouteManifestMatch, getFrontendRouteManifests, registerFrontendRouteManifests } from '@open-mercato/shared/modules/registry'
import type { FrontendRouteManifestEntry } from '@open-mercato/shared/modules/registry'
import { frontendRoutes } from '@/.mercato/generated/frontend-routes.generated'
import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { resolvePortalOrganization } from '@open-mercato/core/modules/directory/lib/resolvePortalOrganization'
import type { Metadata, ResolvingMetadata } from 'next'
import { resolveLocalizedTitleMetadata } from '@/lib/metadata'
import { resolvePageMiddlewareRedirect } from '@open-mercato/shared/lib/middleware/page-executor'
import { frontendMiddlewareEntries } from '@/.mercato/generated/frontend-middleware.generated'

registerFrontendRouteManifests(frontendRoutes)

type FrontendParams = {
  params: Promise<{ slug: string[] }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

async function ensureServerBootstrap() {
  const { bootstrap } = await import('@/bootstrap')
  bootstrap()
}

async function renderAccessDenied() {
  const { translate } = await resolveTranslations()
  return (
    <AccessDeniedMessage
      label={translate('auth.accessDenied.title', 'Access Denied')}
      description={translate('auth.accessDenied.message', 'You do not have permission to view this page. Please contact your administrator.')}
      action={
        <Link href="/" className="text-sm underline hover:opacity-80">
          {translate('auth.accessDenied.home', 'Go to Home')}
        </Link>
      }
    />
  )
}

function isMetadataObject(value: unknown): value is Metadata {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProtectedFrontendRoute(route: FrontendRouteManifestEntry): boolean {
  return Boolean(
    route.requireAuth
    || route.requireCustomerAuth
    || route.requireRoles?.length
    || route.requireFeatures?.length
    || route.requireCustomerFeatures?.length,
  )
}

export async function generateMetadata({ params, searchParams }: FrontendParams, parent: ResolvingMetadata): Promise<Metadata> {
  const p = await params
  const pathname = '/' + (p.slug?.join('/') ?? '')
  const match = findRouteManifestMatch(getFrontendRouteManifests(), pathname)
  if (!match) {
    return {}
  }

  const staticMetadata = await resolveLocalizedTitleMetadata({
    title: match.route.title,
    titleKey: match.route.titleKey,
  })

  if (isProtectedFrontendRoute(match.route) || !match.route.loadMetadata) {
    return staticMetadata
  }

  const pageGenerateMetadata = await match.route.loadMetadata()
  if (typeof pageGenerateMetadata !== 'function') return staticMetadata
  const pageMetadata = await pageGenerateMetadata({ params: match.params, searchParams }, parent)
  return isMetadataObject(pageMetadata) ? { ...staticMetadata, ...pageMetadata } : staticMetadata
}

export default async function SiteCatchAll(props: FrontendParams) {
  return runInOwnedRequestScope(() => renderSiteCatchAll(props))
}

async function renderSiteCatchAll({ params, searchParams }: FrontendParams) {
  const p = await params
  const pathname = '/' + (p.slug?.join('/') ?? '')
  const match = findRouteManifestMatch(getFrontendRouteManifests(), pathname)
  if (!match) return notFound()

  // Bootstrap before any branch, not only where this file builds a container: a public page
  // (no auth gate) is loaded and rendered below, and its server component may call
  // `createRequestContainer()` itself, which throws until `registerDiRegistrars()` has run.
  // Without this the process's first request to such a page fails, then works once any API
  // route has bootstrapped the process (same cold-process gap as `/start`, #5817).
  await ensureServerBootstrap()

  // Customer portal auth gate — separate from staff auth
  if (match.route.requireCustomerAuth) {
    const { getCustomerAuthFromCookies } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuthServer')
    const customerAuth = await getCustomerAuthFromCookies()
    const segments = pathname.split('/').filter(Boolean)
    const orgSlug = segments[0] ?? ''
    if (!customerAuth) {
      redirect(`/${orgSlug}/portal/login`)
    }
    const portalContainer = await createRequestContainer()
    const org = await resolvePortalOrganization(portalContainer, orgSlug, (await headers()).get('host'))
    if (org?.id !== customerAuth.orgId || org.tenantId !== customerAuth.tenantId) return renderAccessDenied()

    const customerFeatures = match.route.requireCustomerFeatures
    if (customerFeatures && customerFeatures.length) {
      const customerRbac = portalContainer.resolve('customerRbacService') as CustomerRbacService
      const ok = await customerRbac.userHasAllFeatures(
        customerAuth.sub,
        customerFeatures as string[],
        { tenantId: customerAuth.tenantId, organizationId: customerAuth.orgId },
      )
      if (!ok) return renderAccessDenied()
    }
    const Component = await match.route.load()
    return <Component params={match.params} />
  }

  // Staff auth gate
  let auth: AuthContext = null
  let container: Awaited<ReturnType<typeof createRequestContainer>> | null = null
  const ensureContainer = async () => {
    if (!container) {
      container = await createRequestContainer()
    }
    return container
  }
  if (match.route.requireAuth) {
    auth = await getAuthFromCookies()
    if (!auth) redirect('/api/auth/session/refresh?redirect=' + encodeURIComponent(pathname))
    const required = match.route.requireRoles || []
    if (required.length) {
      const roles = auth.roles || []
      const ok = required.some(r => roles.includes(r))
      if (!ok) return renderAccessDenied()
    }
    const features = match.route.requireFeatures
    if (features && features.length) {
      const scopeContainer = await ensureContainer()
      const rbac = scopeContainer.resolve('rbacService') as RbacService
      const ok = await rbac.userHasAllFeatures(auth.sub, features, { tenantId: auth.tenantId, organizationId: auth.orgId })
      if (!ok) return renderAccessDenied()
    }
  }
  const middlewareRedirect = await resolvePageMiddlewareRedirect({
    entries: frontendMiddlewareEntries,
    context: {
      pathname,
      mode: 'frontend',
      routeMeta: {
        requireAuth: match.route.requireAuth,
        requireRoles: match.route.requireRoles,
        requireFeatures: match.route.requireFeatures,
      },
      auth,
      ensureContainer,
    },
  })
  if (middlewareRedirect) redirect(middlewareRedirect)
  const Component = await match.route.load()
  return <Component params={match.params} searchParams={searchParams} />
}

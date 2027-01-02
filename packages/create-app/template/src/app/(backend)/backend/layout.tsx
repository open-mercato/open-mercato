import { getRequestScopeContainer, runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { cookies, headers } from 'next/headers'
import { backendRouteMetadata } from '@/.mercato/generated/backend-route-metadata.generated'
import { findRouteManifestMatch } from '@open-mercato/shared/modules/registry'
import {
  projectTenantBrandingToChromeBrand,
  resolveTenantBranding,
  type TenantBranding,
} from '@open-mercato/shared/lib/branding/tenantBranding'
import { TenantBrandStyle } from '@open-mercato/ui/theme/TenantBrandStyle'
import { AppShell } from '@open-mercato/ui/backend/AppShell'
import { AuthSessionGuard } from '@open-mercato/ui/backend/AuthSessionGuard'
import { EMBEDDED_MODE_COOKIE, isEmbeddedModeCookieValue } from '@open-mercato/shared/lib/embedded/mode'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveSupportedLocalesForServerRender } from '@open-mercato/shared/lib/i18n/server-render'
import { resolveForcedLocale } from '@open-mercato/shared/lib/i18n/locale'
import { serializeDictionary } from '@open-mercato/shared/lib/i18n/dictionary-payload'
import { AppI18nProvider } from '@/components/AppProviders'
import { resolveStaffRenderSettings } from '@/app/staff-render-settings'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import { profilePathPrefixes } from '@open-mercato/core/modules/auth/lib/profile-sections'
import { APP_VERSION } from '@open-mercato/shared/lib/version'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { PageInjectionBoundary } from '@open-mercato/ui/backend/injection/PageInjectionBoundary'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BrowserTelemetry } from '@open-mercato/telemetry/browser'
import { resolveBrowserTelemetryConfig } from '@open-mercato/telemetry/browser/server'
import { DemoFeedbackWidget } from '@/components/DemoFeedbackWidget'
import { EnterpriseGdprNotice } from '@/components/EnterpriseGdprNotice'
import { BackendHeaderChrome } from '@/components/BackendHeaderChrome'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { resolveEnterpriseGdprWarningState } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'

function collectStaticSettingsPathPrefixes(): string[] {
  const prefixes = new Set<string>()
  for (const route of backendRouteMetadata) {
    if (route.pageContext !== 'settings') continue
    const href = route.pattern ?? route.path ?? ''
    if (!href || href.includes('[')) continue
    const parts = href.split('/')
    const lastSegment = parts[parts.length - 1]
    if (parts.length > 3 && lastSegment !== 'settings') {
      prefixes.add(parts.slice(0, -1).join('/'))
    }
    prefixes.add(href)
  }
  return Array.from(prefixes)
}

type BackendLayoutProps = {
  children: React.ReactNode
  params: Promise<{ slug?: string[] }>
}

export default async function BackendLayout(props: BackendLayoutProps) {
  return runInOwnedRequestScope(() => renderBackendLayout(props))
}

async function renderBackendLayout({ children, params }: BackendLayoutProps) {
  const { bootstrap } = await import('@/bootstrap')
  bootstrap()
  // The root layout's settings are not re-rendered by a client-side navigation, so a login
  // redirect into the backend would keep the anonymous defaults without this nested provider.
  const { auth, dateLocaleSettings } = await resolveStaffRenderSettings()
  const cookieStore = await cookies()
  const headerStore = await headers()
  const nonce = headerStore.get('x-nonce') ?? undefined
  const host = headerStore.get('host') ?? null

  let tenantBranding: TenantBranding | null = null
  if (auth?.tenantId) {
    try {
      const ownedContainer = getRequestScopeContainer() as AppContainer | null
      const container = ownedContainer ?? await createRequestContainer()
      tenantBranding = await resolveTenantBranding(container, {
        tenantId: auth.tenantId,
        organizationId: auth.orgId ?? null,
        surface: 'backend',
        host,
      })
    } catch (error) {
      reportTelemetryError(error, { module: 'branding', code: 'branding.backend_resolve_failed' })
    }
  }
  const initialBrand = projectTenantBrandingToChromeBrand(tenantBranding)

  let path = headerStore.get('x-next-url') ?? ''
  if (path.includes('?')) path = path.split('?')[0]
  let resolvedParams: { slug?: string[] } = {}
  try {
    resolvedParams = await params
  } catch {
    resolvedParams = {}
  }
  if (!path) {
    const slug = resolvedParams.slug ?? []
    path = '/backend' + (Array.isArray(slug) && slug.length > 0 ? `/${slug.join('/')}` : '')
  }

  // This layout mounts its own `I18nProvider` inside the root layout's, so it has
  // to resolve the served set itself: detecting against the process-wide set would
  // let the admin subtree render a locale the root layout already rejected.
  const supportedLocales = await resolveSupportedLocalesForServerRender()
  const { translate, locale, dict } = await resolveTranslations({ supportedLocales })
  const embeddingConfigured = Boolean(
    process.env.OPENAI_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.MISTRAL_API_KEY ||
    process.env.COHERE_API_KEY ||
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.OLLAMA_BASE_URL,
  )
  const missingConfigMessage = translate(
    'search.messages.missingConfig',
    'Search requires configuring an embedding provider for semantic search.',
  )

  const match = findRouteManifestMatch(backendRouteMetadata, path)
  const currentTitle = match?.route.titleKey
    ? translate(match.route.titleKey, match.route.title)
    : (match?.route.title ?? '')
  const rawBreadcrumb = match?.route.breadcrumb
  const breadcrumb = rawBreadcrumb?.map((item) => ({
    ...item,
    label: item.labelKey ? translate(item.labelKey, item.label || item.labelKey) : item.label,
  }))

  const collapsedCookie = cookieStore.get('om_sidebar_collapsed')?.value
  const initialCollapsed = collapsedCookie === '1'
  const embedded = isEmbeddedModeCookieValue(cookieStore.get(EMBEDDED_MODE_COOKIE)?.value)
  const demoModeEnabled = parseBooleanWithDefault(process.env.DEMO_MODE, true)
  const hideBackendFooter = parseBooleanWithDefault(process.env.OM_HIDE_BACKEND_FOOTER, false)
  const deployEnv = process.env.DEPLOY_ENV
  const baseProductName = translate('appShell.productName', 'Open Mercato')
  const productName = deployEnv && deployEnv !== 'local'
    ? `${baseProductName} (${deployEnv.charAt(0).toUpperCase() + deployEnv.slice(1)})`
    : baseProductName

  const injectionContext = {
    path,
    userId: auth?.sub ?? null,
    tenantId: auth?.tenantId ?? null,
    organizationId: auth?.orgId ?? null,
  }

  // Resolved per request (this layout is force-dynamic), so browser RUM can be
  // toggled per environment without a rebuild. Null keeps the SDK chunk from
  // ever being requested.
  const browserTelemetryConfig = resolveBrowserTelemetryConfig({ cookieHeader: cookieStore.toString() })
  const enterpriseGdprWarningState = resolveEnterpriseGdprWarningState({ env: process.env })
  const enterpriseGdprNoticeAcknowledged = Boolean(cookieStore.get(ENTERPRISE_GDPR_NOTICE_ACK_COOKIE)?.value)
  const showEnterpriseGdprNotice = enterpriseGdprWarningState.shouldWarn && !enterpriseGdprNoticeAcknowledged

  return (
    <AppI18nProvider locale={locale} dict={serializeDictionary(dict)} localeLocked={resolveForcedLocale(process.env) !== null} supportedLocales={supportedLocales}>
      <DateLocaleSettingsProvider value={dateLocaleSettings}>
        <TenantBrandStyle branding={tenantBranding} nonce={nonce} />
        <AppShell
          productName={productName}
          initialBrand={initialBrand}
          email={auth?.email}
          groups={[]}
          currentTitle={currentTitle}
          breadcrumb={breadcrumb}
          sidebarCollapsedDefault={initialCollapsed}
          rightHeaderSlot={embedded ? undefined : (
            <BackendHeaderChrome
              email={auth?.email}
              userId={auth?.sub ?? null}
              embeddingConfigured={embeddingConfigured}
              missingConfigMessage={missingConfigMessage}
              tenantId={auth?.tenantId ?? null}
              organizationId={auth?.orgId ?? null}
            />
          )}
          adminNavApi="/api/auth/admin/nav"
          version={APP_VERSION}
          hideFooter={hideBackendFooter}
          embedded={embedded}
          settingsPathPrefixes={collectStaticSettingsPathPrefixes()}
          settingsSections={[]}
          settingsSectionTitle={translate('backend.nav.settings', 'Settings')}
          profileSections={[]}
          profileSectionTitle={translate('profile.page.title', 'Profile')}
          profilePathPrefixes={profilePathPrefixes}
        >
          {embedded ? <AuthSessionGuard serverUserId={auth?.sub ?? null} /> : null}
          <PageInjectionBoundary path={path} context={injectionContext}>
            {children}
          </PageInjectionBoundary>
          {demoModeEnabled && !embedded ? <DemoFeedbackWidget demoModeEnabled={demoModeEnabled} /> : null}
          {showEnterpriseGdprNotice ? <EnterpriseGdprNotice /> : null}
          <BrowserTelemetry config={browserTelemetryConfig} />
        </AppShell>
      </DateLocaleSettingsProvider>
    </AppI18nProvider>
  )
}

export const dynamic = 'force-dynamic'

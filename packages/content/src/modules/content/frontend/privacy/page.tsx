import { headers } from 'next/headers'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ContentLayout } from '../components/ContentLayout'
import { resolvePublicLegalPage } from '../../lib/publicPageResolver'
import { resolvePublicPageAccount } from '../../lib/publicPageAccount'
import { LegalMarkdownBody } from '../../lib/renderLegalMarkdown'

export const dynamic = 'force-dynamic'

export default async function PrivacyPage() {
  const [{ locale, translate }, requestScope] = await Promise.all([
    resolveTranslations().catch(() => ({
      locale: 'en',
      translate: (_key: string, fallback?: string) => fallback ?? '',
    })),
    Promise.resolve().then(async () => {
      const requestHeaders = await headers()
      const container = requestHeaders ? await createRequestContainer() : null
      return { headers: requestHeaders, container }
    }).catch((error: unknown) => {
      getTelemetryRuntime()?.reportError(error, { module: 'content', code: 'content.legal_documents.request_setup_failed' })
      return { headers: null, container: null }
    }),
  ])
  const [resolved, isAuthenticated] = await Promise.all([
    resolvePublicLegalPage('privacy', { ...requestScope, locale }),
    resolvePublicPageAccount(requestScope.container),
  ])

  const defaultSiteName = translate('content.legal.defaultSiteName', 'Service')
  const siteName = resolved.siteName || defaultSiteName
  const homeLabel = translate('content.legal.home', 'Home')
  const pageTitle = resolved.title || translate('content.legal.title.privacy', 'Privacy Policy')
  const intro = resolved.effectiveAt
    ? `${translate('content.legal.effectiveAsOf', 'Effective as of {date}', {
        date: new Date(resolved.effectiveAt).toLocaleDateString(resolved.locale || 'en', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }),
      })} — ${translate('content.legal.versionLabel', 'Version {version}', { version: String(resolved.version) })}`
    : undefined

  const banner = resolved.isSample ? (
    <Alert status="warning" style="light" data-testid="legal-sample-banner">
      <AlertTitle>{translate('content.legal.sampleBanner.title', 'Sample document — replace before production')}</AlertTitle>
      <AlertDescription>
        {translate(
          'content.legal.sampleBanner.description',
          'No published legal document is configured for this scope. Publish your own document under Content → Legal documents before going live.',
        )}
      </AlertDescription>
    </Alert>
  ) : undefined

  return (
    <ContentLayout
      isAuthenticated={isAuthenticated}
      title={pageTitle}
      intro={intro}
      siteName={siteName}
      banner={banner}
      labels={{
        account: translate('content.legal.account', 'Account'),
        profile: translate('content.legal.profile', 'Profile'),
        settings: translate('content.legal.settings', 'Settings'),
        logout: translate('content.legal.logout', 'Logout'),
        home: homeLabel,
        login: translate('content.legal.login', 'Login'),
        terms: translate('content.legal.terms', 'Terms'),
        privacy: translate('content.legal.privacy', 'Privacy'),
        goHomeAriaLabel: translate('content.legal.goHomeAriaLabel', 'Go to the {siteName} home page', { siteName }),
        footerCopyright: translate('content.legal.footerCopyright', '© {year} {siteName}. All rights reserved.', {
          year: String(new Date().getFullYear()),
          siteName,
        }),
      }}
      breadcrumb={[
        { label: homeLabel, href: '/' },
        { label: pageTitle },
      ]}
    >
      <LegalMarkdownBody markdown={resolved.markdown} />
    </ContentLayout>
  )
}

import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import type { Metadata } from 'next'
import { headers } from 'next/headers'
import './globals.css'
import './theme.css'
import '@/lib/i18n/register-dictionary-loader'
import { serializeDictionary } from '@open-mercato/shared/lib/i18n/dictionary-payload'
import { AppProviders } from '@/components/AppProviders'

import { THEME_INIT_SCRIPT } from '@open-mercato/ui/theme/theme-init-script'
import { detectLocale, loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { resolveSupportedLocalesForServerRender } from '@open-mercato/shared/lib/i18n/server-render'
import { resolveForcedLocale } from '@open-mercato/shared/lib/i18n/locale'
import { resolveStaffRenderSettings } from '@/app/staff-render-settings'
import { resolveDevRuntimeLayoutConfig } from '@open-mercato/shared/lib/dev-runtime/layout'
import { DevRuntimeDiagnosticsBanner } from '@open-mercato/ui/backend/dev/DevRuntimeDiagnosticsBanner'
import { DevRuntimeReporter } from '@open-mercato/ui/backend/dev/DevRuntimeReporter'

export const metadata: Metadata = {
  title: 'Open Mercato',
  description: 'AI-supportive, modular ERP foundation for product & service companies',
  icons: {
    icon: '/open-mercato.svg',
  },
}

type RootLayoutProps = Readonly<{ children: React.ReactNode }>

export default async function RootLayout(props: RootLayoutProps) {
  return runInOwnedRequestScope(() => renderRootLayout(props))
}

async function renderRootLayout({ children }: RootLayoutProps) {
  const nonce = (await headers()).get('x-nonce') ?? undefined
  // Resolved server-side (the tenant's Settings selection needs a container and
  // the app registry) and handed to the client provider, which can read neither.
  const supportedLocales = await resolveSupportedLocalesForServerRender()
  const locale = await detectLocale({ supportedLocales })
  const dict = await loadDictionary(locale)
  const { dateLocaleSettings } = await resolveStaffRenderSettings()
  const localeLocked = resolveForcedLocale(process.env) !== null
  const noticeBarsEnabled = process.env.OM_INTEGRATION_TEST !== 'true'
  const devRuntime = resolveDevRuntimeLayoutConfig(process.env)
  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {devRuntime.meta.map((meta) => (
          <meta key={meta.name} name={meta.name} content={meta.content} />
        ))}
      </head>
      <body className="antialiased" suppressHydrationWarning data-gramm="false">
        <script id="om-theme-init" nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <AppProviders nonce={nonce} locale={locale} dict={serializeDictionary(dict)} localeLocked={localeLocked} supportedLocales={supportedLocales} dateLocaleSettings={dateLocaleSettings} noticeBarsEnabled={noticeBarsEnabled}>
          {devRuntime.enabled ? <DevRuntimeReporter /> : null}
          {devRuntime.bannerEnabled ? <DevRuntimeDiagnosticsBanner /> : null}
          {children}
        </AppProviders>
      </body>
    </html>
  );
}

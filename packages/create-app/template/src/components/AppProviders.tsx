"use client"

import type { ComponentProps, ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import type { Dict } from '@open-mercato/shared/lib/i18n/context'
import { deserializeDictionary, type DictionaryPayload } from '@open-mercato/shared/lib/i18n/dictionary-payload'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { ThemeProvider } from '@open-mercato/ui/theme/ThemeProvider'
import { QueryProvider } from '@open-mercato/ui/theme/QueryProvider'
import { FrontendLayout } from '@open-mercato/ui/frontend/Layout'
import { AuthFooter } from '@open-mercato/ui/frontend/AuthFooter'
import { ClientBootstrapProvider, resolveClientBootstrapProfile } from '@/components/ClientBootstrap'
import { GlobalNoticeBars } from '@/components/GlobalNoticeBars'
import { ComponentOverridesBootstrap } from '@/components/ComponentOverridesBootstrap'
import { ContentSecurityPolicyProvider } from '@open-mercato/ui/theme/ContentSecurityPolicyProvider'

type AppProvidersProps = {
  children: ReactNode
  locale: Locale
  dict: Dict | DictionaryPayload
  localeLocked: boolean
  supportedLocales: readonly Locale[]
  noticeBarsEnabled: boolean
  nonce?: string
}

type AppI18nProviderProps = Omit<ComponentProps<typeof I18nProvider>, 'dict'> & { dict: Dict | DictionaryPayload }

export function AppI18nProvider({ dict, ...props }: AppI18nProviderProps) {
  const dictionary = Array.isArray(dict) ? deserializeDictionary(dict) : dict
  return <I18nProvider {...props} dict={dictionary} />
}

export function AppProviders({ children, locale, dict, localeLocked, supportedLocales, noticeBarsEnabled, nonce }: AppProvidersProps) {
  const profile = resolveClientBootstrapProfile(usePathname())
  return (
    <ContentSecurityPolicyProvider nonce={nonce}>
      <AppI18nProvider locale={locale} dict={dict} localeLocked={localeLocked} supportedLocales={supportedLocales}>
        <ClientBootstrapProvider profile={profile}>
          <ComponentOverridesBootstrap profile={profile}>
            <ThemeProvider>
              <QueryProvider>
                <FrontendLayout footer={<AuthFooter hideOnLogin />}>{children}</FrontendLayout>
                {noticeBarsEnabled ? <GlobalNoticeBars /> : null}
              </QueryProvider>
            </ThemeProvider>
          </ComponentOverridesBootstrap>
        </ClientBootstrapProvider>
      </AppI18nProvider>
    </ContentSecurityPolicyProvider>
  )
}

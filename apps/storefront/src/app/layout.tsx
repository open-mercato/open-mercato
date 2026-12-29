import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { connection } from 'next/server'
import '@fontsource-variable/inter'
import './globals.css'
import { ToastProvider } from '@/components/toast-provider'
import { TranslationsProvider } from '@/components/translations'
import { FavouritesProvider } from '@/components/favourites-provider'
import { readFavourites } from '@/lib/favourites-server'
import { getStorefrontContext } from '@/lib/api'
import { readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import { renderBrandingCss } from '@/lib/branding'
import type { StorefrontContext } from '@/lib/types'
import { createTranslator } from '@/i18n'

async function loadShell(): Promise<{ context: StorefrontContext } | null> {
  await connection()
  try {
    return { context: await getStorefrontContext() }
  } catch (error) {
    console.error('[storefront] store context failed', error)
    return null
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const shell = await loadShell()
  if (!shell) return { robots: { index: false, follow: false } }
  const { store, buyer } = shell.context
  const favicon = resolveMediaUrl(store.settings.branding?.faviconUrl ?? null, readEnvironment())
  return {
    title: { default: store.settings.seo?.defaultTitle ?? store.name, template: `%s | ${store.name}` },
    description: store.settings.seo?.defaultDescription ?? undefined,
    icons: favicon ? { icon: favicon } : undefined,
    robots: buyer.isAuthenticated ? { index: false, follow: false } : undefined,
  }
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const shell = await loadShell()
  if (!shell) {
    const t = createTranslator('en')
    return (
      <html lang="en">
        <body>
          <main className="flex flex-1 flex-col px-sf-gutter-sm py-16 sm:px-sf-gutter-md">
            <h1 className="text-sf-title lg:text-sf-display-s">{t('unavailable.title')}</h1>
          </main>
        </body>
      </html>
    )
  }
  const { context } = shell
  const t = createTranslator(context.effectiveLocale)
  const brandingCss = renderBrandingCss(context.store.settings.branding)
  return (
    <html lang={context.effectiveLocale} className="scroll-pb-24 scroll-pt-20 lg:scroll-pb-6 lg:scroll-pt-36">
      <head>{brandingCss ? <style dangerouslySetInnerHTML={{ __html: brandingCss }} /> : null}</head>
      <body>
        <TranslationsProvider locale={context.effectiveLocale}>
          <ToastProvider dismissLabel={t('toast.dismiss')}>
            <FavouritesProvider initialKeys={await readFavourites()}>{children}</FavouritesProvider>
          </ToastProvider>
        </TranslationsProvider>
      </body>
    </html>
  )
}

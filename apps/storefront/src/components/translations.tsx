'use client'

import * as React from 'react'
import { createTranslator, type Translate } from '@/i18n'

const TranslationsContext = React.createContext<Translate>(createTranslator('en'))
const LocaleContext = React.createContext('en')

export function TranslationsProvider({ locale, children }: { locale: string; children: React.ReactNode }) {
  const translate = React.useMemo(() => createTranslator(locale), [locale])
  return (
    <LocaleContext.Provider value={locale}>
      <TranslationsContext.Provider value={translate}>{children}</TranslationsContext.Provider>
    </LocaleContext.Provider>
  )
}

export function useT(): Translate {
  return React.useContext(TranslationsContext)
}

export function useLocale(): string {
  return React.useContext(LocaleContext)
}

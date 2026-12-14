/** @jest-environment jsdom */
import type { ComponentType } from 'react'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import german from '../../../i18n/de.json'
import english from '../../../i18n/en.json'
import spanish from '../../../i18n/es.json'
import korean from '../../../i18n/ko.json'
import polish from '../../../i18n/pl.json'
import DesignSystemGalleryPage from '../page'

jest.mock('next/dynamic', () => (_loader: unknown, { loading }: { loading: ComponentType }) => loading)

const loadingLabels = [
  ['de', german, 'Designsystem-Galerie wird geladen…'],
  ['en', english, 'Loading the design system gallery…'],
  ['es', spanish, 'Cargando la galería del sistema de diseño…'],
  ['ko', korean, '디자인 시스템 갤러리를 불러오는 중…'],
  ['pl', polish, 'Ładowanie galerii systemu projektowego…'],
] as const

it.each(loadingLabels)('labels the pending gallery in %s using only its own dictionary', (locale, dict, label) => {
  render(
    <I18nProvider locale={locale} dict={dict}>
      <DesignSystemGalleryPage />
    </I18nProvider>,
  )

  expect(screen.getByRole('status', { name: label })).toHaveAttribute('aria-busy', 'true')
})

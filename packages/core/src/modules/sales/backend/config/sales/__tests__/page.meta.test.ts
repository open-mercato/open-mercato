import enSales from '../../../../i18n/en.json'
import plSales from '../../../../i18n/pl.json'
import deSales from '../../../../i18n/de.json'
import esSales from '../../../../i18n/es.json'
import koSales from '../../../../i18n/ko.json'
import { metadata } from '../page.meta'

describe('Sales settings page metadata localization (#11808)', () => {
  it.each([
    ['en', enSales, 'Sales'],
    ['pl', plSales, 'Sprzedaż'],
    ['de', deSales, 'Vertrieb'],
    ['es', esSales, 'Ventas'],
    ['ko', koSales, '판매'],
  ] as const)('defines sales.config.nav.sales in %s dictionary for page title and breadcrumb', (_locale, dict, expected) => {
    const dictionary = dict as Record<string, string>
    expect(metadata.pageTitleKey).toBe('sales.config.nav.sales')
    expect(dictionary[metadata.pageTitleKey]).toBe(expected)
    expect(metadata.breadcrumb[0].labelKey).toBe('sales.config.nav.sales')
    expect(dictionary[metadata.breadcrumb[0].labelKey]).toBe(expected)
  })
})

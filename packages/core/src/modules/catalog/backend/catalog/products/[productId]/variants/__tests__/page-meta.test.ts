/**
 * @jest-environment node
 */
import de from '../../../../../../i18n/de.json'
import en from '../../../../../../i18n/en.json'
import es from '../../../../../../i18n/es.json'
import ko from '../../../../../../i18n/ko.json'
import pl from '../../../../../../i18n/pl.json'
import { metadata as createVariantMeta } from '../create/page.meta'
import { metadata as editVariantMeta } from '../[variantId]/page.meta'

type PageMeta = {
  pageTitle?: string
  pageTitleKey?: string
  navHidden?: boolean
}

const dicts: Record<string, Record<string, string>> = {
  en: en as Record<string, string>,
  pl: pl as Record<string, string>,
  de: de as Record<string, string>,
  es: es as Record<string, string>,
  ko: ko as Record<string, string>,
}

const pages: Array<[string, PageMeta, string, string]> = [
  ['catalog/products/[productId]/variants/create', createVariantMeta, 'Create variant', 'catalog.variants.form.createTitle'],
  ['catalog/products/[productId]/variants/[variantId]', editVariantMeta, 'Edit variant', 'catalog.variants.form.editTitle'],
]

describe('catalog variant create/edit page metadata i18n', () => {
  describe.each(pages)('%s', (_route, meta, expectedTitle, expectedTitleKey) => {
    it('declares pageTitle, pageTitleKey, and keeps navHidden', () => {
      expect(meta.pageTitle).toBe(expectedTitle)
      expect(meta.pageTitleKey).toBe(expectedTitleKey)
      expect(meta.navHidden).toBe(true)
    })

    it('resolves pageTitleKey in every shipped locale with a localized value', () => {
      const key = meta.pageTitleKey!
      for (const [locale, dict] of Object.entries(dicts)) {
        const value = dict[key]
        expect(`${locale}:${typeof value === 'string' ? value.trim() : ''}`).not.toBe(`${locale}:`)
        expect(value).not.toBe('Open Mercato')
      }
      expect(dicts.en[key]).toBe(expectedTitle)
      for (const locale of ['pl', 'de', 'es', 'ko']) {
        expect(dicts[locale][key]).not.toBe(dicts.en[key])
      }
    })
  })
})

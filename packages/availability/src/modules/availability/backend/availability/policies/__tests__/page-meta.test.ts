/**
 * @jest-environment node
 */
import de from '../../../../i18n/de.json'
import en from '../../../../i18n/en.json'
import es from '../../../../i18n/es.json'
import ko from '../../../../i18n/ko.json'
import pl from '../../../../i18n/pl.json'
import { metadata as createPolicyMeta } from '../create/page.meta'
import { metadata as editPolicyMeta } from '../[id]/page.meta'

type PageMeta = {
  pageTitle?: string
  pageTitleKey?: string
  breadcrumb?: Array<{ label?: string; labelKey?: string; href?: string }>
}

const dicts: Record<string, Record<string, string>> = {
  en: en as Record<string, string>,
  pl: pl as Record<string, string>,
  de: de as Record<string, string>,
  es: es as Record<string, string>,
  ko: ko as Record<string, string>,
}

const pages: Array<[string, PageMeta, string, string]> = [
  ['availability/policies/create', createPolicyMeta, 'Create Availability Policy', 'availability.policies.create.title'],
  ['availability/policies/[id]', editPolicyMeta, 'Edit Availability Policy', 'availability.policies.edit.title'],
]

describe('availability policy create/edit page metadata i18n', () => {
  describe.each(pages)('%s', (_route, meta, expectedTitle, expectedTitleKey) => {
    it('declares pageTitle and pageTitleKey', () => {
      expect(meta.pageTitle).toBe(expectedTitle)
      expect(meta.pageTitleKey).toBe(expectedTitleKey)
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

import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import english from '../i18n/en.json'
import polish from '../i18n/pl.json'
import german from '../i18n/de.json'
import spanish from '../i18n/es.json'
import korean from '../i18n/ko.json'

const codeAuditKeys = [
  'promotions.audit.code.create',
  'promotions.audit.code.update',
  'promotions.audit.code.delete',
] as const

describe('promotional code audit action labels', () => {
  it('names the promotional code actions in Polish', () => {
    const translate = createTranslator(polish)
    expect(translate('promotions.audit.code.create', 'Create promotional code')).toBe('Utwórz kod promocyjny')
    expect(translate('promotions.audit.code.update', 'Update promotional code')).toBe('Zaktualizuj kod promocyjny')
    expect(translate('promotions.audit.code.delete', 'Delete promotional code')).toBe('Usuń kod promocyjny')
  })

  it.each([
    ['de', german],
    ['es', spanish],
    ['ko', korean],
  ])('translates the promotional code actions in %s', (_locale, dictionary) => {
    const translateLocalized = createTranslator(dictionary)
    const translateEnglish = createTranslator(english)
    for (const key of codeAuditKeys) {
      expect(translateLocalized(key, key)).not.toBe(translateEnglish(key, key))
    }
  })
})

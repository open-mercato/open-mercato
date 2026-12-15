import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polish from '../i18n/pl.json'

describe('Polish cart copy', () => {
  it('names the permission group in Polish', () => {
    const translate = createTranslator(polish)
    expect(translate('auth.acl.modules.cart', 'Cart')).toBe('Koszyk')
  })
})

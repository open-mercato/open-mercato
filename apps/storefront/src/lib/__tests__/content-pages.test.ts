import { findPrivacyPage, isPageSlug, offsetHeadings, toPageLinks } from '@/lib/content-pages'

const ref = (slug: string, title: string) => ({ slug, title, locale: 'en', updatedAt: '2026-11-12T09:00:00.000Z' })

describe('content pages', () => {
  it('accepts plain slugs only', () => {
    expect(isPageSlug('privacy')).toBe(true)
    expect(isPageSlug('terms-of-sale')).toBe(true)
    expect(isPageSlug('../context')).toBe(false)
    expect(isPageSlug('Privacy')).toBe(false)
    expect(isPageSlug('')).toBe(false)
  })

  it('turns published pages into links and drops entries it cannot address', () => {
    expect(toPageLinks([ref('privacy', ' Privacy policy '), ref('a/b', 'Broken'), ref('terms', ' ')])).toEqual([{ href: '/pages/privacy', title: 'Privacy policy' }])
  })

  it('finds the privacy policy by its slug', () => {
    expect(findPrivacyPage([ref('terms', 'Terms'), ref('privacy', 'Privacy policy')])).toEqual({ href: '/pages/privacy', title: 'Privacy policy' })
    expect(findPrivacyPage([ref('terms', 'Terms')])).toBeNull()
  })

  it('moves authored headings one level down only when the body starts its own first level', () => {
    expect(offsetHeadings('<h1 class="x">A</h1><h2>B</h2><h6>C</h6>')).toBe('<h2 class="x">A</h2><h3>B</h3><h6>C</h6>')
    expect(offsetHeadings('<h2>B</h2><p>header</p>')).toBe('<h2>B</h2><p>header</p>')
  })
})

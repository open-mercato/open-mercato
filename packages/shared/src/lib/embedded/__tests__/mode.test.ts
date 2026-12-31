import {
  EMBEDDED_MODE_COOKIE,
  buildEmbeddedModeCookieOptions,
  isEmbeddedModeCookieValue,
  parseEmbeddedModeToggle,
  rewriteCookieHeader,
} from '../mode'

describe('embedded mode helpers', () => {
  test('parses the embed toggle', () => {
    expect(parseEmbeddedModeToggle('1')).toBe(true)
    expect(parseEmbeddedModeToggle(' TRUE ')).toBe(true)
    expect(parseEmbeddedModeToggle('0')).toBe(false)
    expect(parseEmbeddedModeToggle('off')).toBe(false)
    expect(parseEmbeddedModeToggle('maybe')).toBeNull()
    expect(parseEmbeddedModeToggle(null)).toBeNull()
  })

  test('only the exact cookie value enables the mode', () => {
    expect(isEmbeddedModeCookieValue('1')).toBe(true)
    expect(isEmbeddedModeCookieValue('true')).toBe(false)
    expect(isEmbeddedModeCookieValue(undefined)).toBe(false)
  })

  test('cookie is http-only and site-wide', () => {
    expect(buildEmbeddedModeCookieOptions()).toMatchObject({ path: '/', sameSite: 'lax', httpOnly: true })
  })

  test('rewrites the request cookie header', () => {
    expect(rewriteCookieHeader('a=1; om_embedded=0; b=2', EMBEDDED_MODE_COOKIE, '1')).toBe('a=1; b=2; om_embedded=1')
    expect(rewriteCookieHeader('a=1; om_embedded=1', EMBEDDED_MODE_COOKIE, null)).toBe('a=1')
    expect(rewriteCookieHeader(null, EMBEDDED_MODE_COOKIE, '1')).toBe('om_embedded=1')
    expect(rewriteCookieHeader('om_embedded_other=1', EMBEDDED_MODE_COOKIE, null)).toBe('om_embedded_other=1')
  })
})

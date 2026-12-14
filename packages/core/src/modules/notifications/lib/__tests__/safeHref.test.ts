import { isSafeNotificationHref } from '../safeHref'

describe('notification same-origin paths', () => {
  it.each(['/\\evil.example', '//evil.example', '/\n/evil.example', '/\r/evil.example', '/\t/evil.example', '/\u0000/evil.example', 'https://evil.example'])('rejects unsafe path %j', (href) => {
    expect(isSafeNotificationHref(href)).toBe(false)
  })

  it.each(['/backend/notifications', '/backend/records/123?tab=details#activity', '/'])('keeps safe path %j', (href) => {
    expect(isSafeNotificationHref(href)).toBe(true)
  })
})

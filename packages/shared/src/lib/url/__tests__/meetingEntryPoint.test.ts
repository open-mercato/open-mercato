import {
  isAllowedMeetingEntryPointUri,
  isAllowedMeetingUrl,
} from '../meetingEntryPoint'

describe('isAllowedMeetingEntryPointUri', () => {
  it('allows https for video and more', () => {
    expect(isAllowedMeetingEntryPointUri('video', 'https://meet.google.com/abc-defg-hij')).toBe(true)
    expect(isAllowedMeetingEntryPointUri('more', 'https://tel.meet/abc-defg-hij?pin=123')).toBe(true)
  })

  it('rejects http, javascript, data, and malformed URIs for video and more', () => {
    expect(isAllowedMeetingEntryPointUri('video', 'http://meet.google.com/abc')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('more', 'http://example.com/more')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('video', 'javascript:alert(1)')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('video', 'data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('video', 'https://')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('video', '')).toBe(false)
  })

  it('allows tel only for phone', () => {
    expect(isAllowedMeetingEntryPointUri('phone', 'tel:+1-555-0100')).toBe(true)
    expect(isAllowedMeetingEntryPointUri('phone', 'https://example.com')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('phone', 'javascript:alert(1)')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('phone', 'tel:')).toBe(false)
  })

  it('allows sip and sips only for sip', () => {
    expect(isAllowedMeetingEntryPointUri('sip', 'sip:room@meet.example.com')).toBe(true)
    expect(isAllowedMeetingEntryPointUri('sip', 'sips:room@meet.example.com')).toBe(true)
    expect(isAllowedMeetingEntryPointUri('sip', 'https://meet.example.com')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('sip', 'sip:')).toBe(false)
  })

  it('rejects unknown entry point types, control chars, and overly long URIs', () => {
    expect(isAllowedMeetingEntryPointUri('other', 'https://example.com')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('video', 'https://example.com/\nfoo')).toBe(false)
    expect(isAllowedMeetingEntryPointUri('video', `https://example.com/${'a'.repeat(2050)}`)).toBe(false)
  })
})

describe('isAllowedMeetingUrl', () => {
  it('allows http and https meeting URLs up to 2048 chars', () => {
    expect(isAllowedMeetingUrl('https://meet.google.com/abc-defg-hij')).toBe(true)
    expect(isAllowedMeetingUrl('http://localhost:3000/room')).toBe(true)
  })

  it('rejects javascript, data, tel, sip, and overly long URLs', () => {
    expect(isAllowedMeetingUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedMeetingUrl('data:text/html,hi')).toBe(false)
    expect(isAllowedMeetingUrl('tel:+15550100')).toBe(false)
    expect(isAllowedMeetingUrl('sip:room@example.com')).toBe(false)
    expect(isAllowedMeetingUrl(`https://example.com/${'a'.repeat(2050)}`)).toBe(false)
  })
})

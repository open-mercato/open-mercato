import { getGuidedTourConfig, resetGuidedTourConfigForTests } from '../lib/config'

describe('guided tours config', () => {
  afterEach(() => resetGuidedTourConfigForTests())

  it('uses safe defaults', () => {
    const config = getGuidedTourConfig({})
    expect(config.enabled).toBe(false)
    expect(config.embeddedEnabled).toBe(false)
    expect(config.allowedOrigins).toEqual([])
    expect(config.navAllowlist).toEqual([])
    expect(config.anchorTimeoutMs).toBe(5000)
  })

  it('clamps the anchor timeout', () => {
    expect(getGuidedTourConfig({ GUIDED_TOUR_ANCHOR_TIMEOUT_MS: '10' }).anchorTimeoutMs).toBe(500)
    expect(getGuidedTourConfig({ GUIDED_TOUR_ANCHOR_TIMEOUT_MS: '999999' }).anchorTimeoutMs).toBe(30000)
    expect(getGuidedTourConfig({ GUIDED_TOUR_ANCHOR_TIMEOUT_MS: '8000' }).anchorTimeoutMs).toBe(8000)
  })

  it('throws on a non-numeric timeout', () => {
    expect(() => getGuidedTourConfig({ GUIDED_TOUR_ANCHOR_TIMEOUT_MS: 'abc' })).toThrow('[internal]')
  })

  it('validates the nav allowlist', () => {
    expect(getGuidedTourConfig({ GUIDED_TOUR_NAV_ALLOWLIST: '/backend/customers, /backend/planner/*' }).navAllowlist)
      .toEqual(['/backend/customers', '/backend/planner/*'])
    expect(() => getGuidedTourConfig({ GUIDED_TOUR_NAV_ALLOWLIST: 'backend/customers' })).toThrow('[internal]')
  })

  it('throws on invalid origins', () => {
    expect(() => getGuidedTourConfig({ GUIDED_TOUR_ALLOWED_ORIGINS: 'https://*.example.com' })).toThrow('[internal]')
    expect(() => getGuidedTourConfig({ GUIDED_TOUR_ALLOWED_ORIGINS: 'not a url' })).toThrow('[internal]')
  })

  it('requires both flags and at least one origin for embedded', () => {
    const origins = 'https://tutorials.example.com'
    expect(getGuidedTourConfig({ GUIDED_TOUR_ENABLED: 'true', GUIDED_TOUR_EMBEDDED_ENABLED: 'true' }).embeddedEnabled).toBe(false)
    expect(getGuidedTourConfig({ GUIDED_TOUR_EMBEDDED_ENABLED: 'true', GUIDED_TOUR_ALLOWED_ORIGINS: origins }).embeddedEnabled).toBe(false)
    expect(getGuidedTourConfig({ GUIDED_TOUR_ENABLED: 'true', GUIDED_TOUR_ALLOWED_ORIGINS: origins }).embeddedEnabled).toBe(false)
    const on = getGuidedTourConfig({
      GUIDED_TOUR_ENABLED: 'true',
      GUIDED_TOUR_EMBEDDED_ENABLED: 'true',
      GUIDED_TOUR_ALLOWED_ORIGINS: origins,
    })
    expect(on.embeddedEnabled).toBe(true)
    expect(on.frameAncestors).toEqual([origins])
  })

  it('memoises the process env config until reset', () => {
    process.env.GUIDED_TOUR_ANCHOR_TIMEOUT_MS = '1000'
    try {
      expect(getGuidedTourConfig().anchorTimeoutMs).toBe(1000)
      process.env.GUIDED_TOUR_ANCHOR_TIMEOUT_MS = '2000'
      expect(getGuidedTourConfig().anchorTimeoutMs).toBe(1000)
      resetGuidedTourConfigForTests()
      expect(getGuidedTourConfig().anchorTimeoutMs).toBe(2000)
    } finally {
      delete process.env.GUIDED_TOUR_ANCHOR_TIMEOUT_MS
    }
  })
})

import {
  HostnameNormalizationError,
  normalizeHostname,
  platformDomains,
  readForcedHost,
  tryNormalizeHostname,
} from '../hostname'

describe('@open-mercato/shared/lib/hostname', () => {
  const originalEnv = process.env

  afterEach(() => {
    process.env = originalEnv
  })

  describe('normalizeHostname / tryNormalizeHostname', () => {
    it('normalizes case, protocol, path, port, trailing dot, and IDN', () => {
      expect(normalizeHostname('https://Shop.Example.COM:8443/path?a=1#h')).toBe('shop.example.com')
      expect(normalizeHostname('Portal.Example.com.')).toBe('portal.example.com')
      expect(normalizeHostname('münchen.de')).toBe('xn--mnchen-3ya.de')
    })

    it('strips a query or fragment directly after the authority', () => {
      expect(normalizeHostname('https://Shop.Example.COM.:8443?view=1#details')).toBe('shop.example.com')
      expect(normalizeHostname('Shop.Example.COM#details')).toBe('shop.example.com')
    })

    it('rejects empty, single-label, IP literals, and invalid DNS labels', () => {
      expect(() => normalizeHostname('')).toThrow(HostnameNormalizationError)
      expect(() => normalizeHostname('localhost')).toThrow(HostnameNormalizationError)
      expect(() => normalizeHostname('127.0.0.1')).toThrow(HostnameNormalizationError)
      expect(tryNormalizeHostname('not_a_valid..host')).toBeNull()
      expect(tryNormalizeHostname('valid.example.org')).toBe('valid.example.org')
    })
  })

  describe('platformDomains', () => {
    it('defaults to localhost and openmercato.com', () => {
      process.env = { ...originalEnv }
      delete process.env.PLATFORM_DOMAINS
      expect(platformDomains()).toEqual(['localhost', 'openmercato.com'])
    })

    it('parses and lowercases PLATFORM_DOMAINS', () => {
      process.env = { ...originalEnv, PLATFORM_DOMAINS: ' App.Example.com , localhost , ' }
      expect(platformDomains()).toEqual(['app.example.com', 'localhost'])
    })
  })

  describe('readForcedHost', () => {
    it('returns x-force-host only in test env when secret matches', () => {
      process.env = { ...originalEnv, NODE_ENV: 'test', FORCE_HOST_SECRET: 's3cr3t' }
      const headers = new Headers({
        'x-force-host': 'tenant.example.com',
        'x-force-host-secret': 's3cr3t',
      })
      expect(readForcedHost(headers)).toBe('tenant.example.com')

      const badSecret = new Headers({
        'x-force-host': 'tenant.example.com',
        'x-force-host-secret': 'wrong',
      })
      expect(readForcedHost(badSecret)).toBeNull()
    })

    it('returns null outside test env or when FORCE_HOST_SECRET is unset', () => {
      process.env = { ...originalEnv, NODE_ENV: 'production', FORCE_HOST_SECRET: 's3cr3t' }
      const headers = new Headers({
        'x-force-host': 'tenant.example.com',
        'x-force-host-secret': 's3cr3t',
      })
      expect(readForcedHost(headers)).toBeNull()

      process.env = { ...originalEnv, NODE_ENV: 'test' }
      delete process.env.FORCE_HOST_SECRET
      expect(readForcedHost(headers)).toBeNull()
    })
  })
})

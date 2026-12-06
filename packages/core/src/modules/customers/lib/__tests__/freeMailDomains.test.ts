import {
  DEFAULT_FREE_MAIL_DOMAINS,
  FREE_MAIL_DOMAIN_LIST_LIMIT,
  isFreeMailDomain,
  normalizeFreeMailDomain,
  parseFreeMailDomainOverrides,
  resolveFreeMailPolicy,
  validateFreeMailDomainLists,
} from '../freeMailDomains'
import { customerFreeMailDomainsRequestSchema } from '../../data/validators'

describe('freeMailDomains', () => {
  describe('DEFAULT_FREE_MAIL_DOMAINS', () => {
    it('is frozen and contains the documented providers', () => {
      expect(Object.isFrozen(DEFAULT_FREE_MAIL_DOMAINS)).toBe(true)
      for (const domain of ['gmail.com', 'outlook.com', 'wp.pl', 'onet.pl', 'gmx.de', 'naver.com', '126.com']) {
        expect(DEFAULT_FREE_MAIL_DOMAINS).toContain(domain)
      }
      expect(new Set(DEFAULT_FREE_MAIL_DOMAINS).size).toBe(DEFAULT_FREE_MAIL_DOMAINS.length)
    })
  })

  describe('normalizeFreeMailDomain', () => {
    it('lowercases, trims and strips a leading @, www. and trailing dots', () => {
      expect(normalizeFreeMailDomain('  Gmail.COM ')).toBe('gmail.com')
      expect(normalizeFreeMailDomain('@example-mail.test')).toBe('example-mail.test')
      expect(normalizeFreeMailDomain('www.Example.com')).toBe('example.com')
      expect(normalizeFreeMailDomain('example.com.')).toBe('example.com')
    })

    it('rejects values that are not domain names', () => {
      expect(normalizeFreeMailDomain('')).toBeNull()
      expect(normalizeFreeMailDomain('localhost')).toBeNull()
      expect(normalizeFreeMailDomain('not a domain.com')).toBeNull()
      expect(normalizeFreeMailDomain('user@gmail.com')).toBeNull()
      expect(normalizeFreeMailDomain('https://gmail.com')).toBeNull()
    })
  })

  describe('validateFreeMailDomainLists', () => {
    it('normalizes and deduplicates valid entries', () => {
      const { lists, issues } = validateFreeMailDomainLists({
        additional: ['Example-Mail.test', 'example-mail.test', '@corp-mail.test'],
        excluded: ['WP.pl', 'wp.pl'],
      })
      expect(issues).toEqual([])
      expect(lists).toEqual({ additional: ['example-mail.test', 'corp-mail.test'], excluded: ['wp.pl'] })
    })

    it('reports invalid entries by list and index', () => {
      const { issues } = validateFreeMailDomainLists({
        additional: ['ok-mail.test', 'nope', 'also ok.test'],
        excluded: ['bad'],
      })
      expect(issues).toEqual([
        { list: 'additional', index: 1, code: 'invalid_domain' },
        { list: 'additional', index: 2, code: 'invalid_domain' },
        { list: 'excluded', index: 0, code: 'invalid_domain' },
      ])
    })

    it('rejects exclusions that are not in the default list', () => {
      const { lists, issues } = validateFreeMailDomainLists({
        additional: [],
        excluded: ['gmail.com', 'example-mail.test'],
      })
      expect(issues).toEqual([{ list: 'excluded', index: 1, code: 'not_a_default' }])
      expect(lists.excluded).toEqual(['gmail.com'])
    })
  })

  describe('parseFreeMailDomainOverrides', () => {
    it('returns null for missing or malformed values', () => {
      expect(parseFreeMailDomainOverrides(null)).toBeNull()
      expect(parseFreeMailDomainOverrides('gmail.com')).toBeNull()
      expect(parseFreeMailDomainOverrides([])).toBeNull()
      expect(parseFreeMailDomainOverrides({ additional: ['x.test'], excluded: [] })).toBeNull()
    })

    it('silently prunes stale exclusions and invalid stored entries', () => {
      const parsed = parseFreeMailDomainOverrides({
        additional: ['Example-Mail.test', 'nope', 42],
        excluded: ['wp.pl', 'dropped-default.test', 'onet.pl'],
        updatedAt: '2026-12-01T10:00:00.000Z',
      })
      expect(parsed).toEqual({
        additional: ['example-mail.test'],
        excluded: ['wp.pl', 'onet.pl'],
        updatedAt: '2026-12-01T10:00:00.000Z',
      })
    })
  })

  describe('resolveFreeMailPolicy + isFreeMailDomain', () => {
    it('uses the defaults when there are no overrides', () => {
      const policy = resolveFreeMailPolicy(null)
      expect(policy.effective.size).toBe(DEFAULT_FREE_MAIL_DOMAINS.length)
      expect(isFreeMailDomain('gmail.com', policy)).toBe(true)
      expect(isFreeMailDomain('acme.com', policy)).toBe(false)
    })

    it('applies additions and exclusions', () => {
      const policy = resolveFreeMailPolicy({ additional: ['example-mail.test'], excluded: ['wp.pl'] })
      expect(isFreeMailDomain('example-mail.test', policy)).toBe(true)
      expect(isFreeMailDomain('wp.pl', policy)).toBe(false)
      expect(isFreeMailDomain('gmail.com', policy)).toBe(true)
    })

    it('matches subdomains of an effective domain but not lookalike suffixes', () => {
      const policy = resolveFreeMailPolicy(null)
      expect(isFreeMailDomain('mail.Gmail.com', policy)).toBe(true)
      expect(isFreeMailDomain('eu.mx.yahoo.co.uk', policy)).toBe(true)
      expect(isFreeMailDomain('notgmail.com', policy)).toBe(false)
      expect(isFreeMailDomain('co.uk', policy)).toBe(false)
      expect(isFreeMailDomain('invalid', policy)).toBe(false)
    })
  })

  describe('request schema limits', () => {
    it('caps each list at FREE_MAIL_DOMAIN_LIST_LIMIT entries and rejects unknown keys', () => {
      const atLimit = Array.from({ length: FREE_MAIL_DOMAIN_LIST_LIMIT }, (_, index) => `d${index}.test`)
      expect(customerFreeMailDomainsRequestSchema.safeParse({ additional: atLimit, excluded: [] }).success).toBe(true)
      expect(
        customerFreeMailDomainsRequestSchema.safeParse({ additional: [...atLimit, 'extra.test'], excluded: [] }).success,
      ).toBe(false)
      expect(
        customerFreeMailDomainsRequestSchema.safeParse({ additional: [], excluded: [], organizationId: 'x' }).success,
      ).toBe(false)
    })
  })
})

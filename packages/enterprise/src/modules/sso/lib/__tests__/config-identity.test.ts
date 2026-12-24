import {
  hasSsoIdentityChanged,
  normalizeClientIdForComparison,
  normalizeIssuerForComparison,
  requiresClientSecretReentry,
} from '../config-identity'

describe('SSO config identity normalization and secret re-entry checks', () => {
  describe('normalizeIssuerForComparison', () => {
    it('normalizes scheme/host case, default port, and trailing slashes', () => {
      expect(normalizeIssuerForComparison('https://IDP.Example.COM:443/')).toBe('https://idp.example.com')
      expect(normalizeIssuerForComparison('https://idp.example.com')).toBe('https://idp.example.com')
      expect(normalizeIssuerForComparison('  https://idp.example.com/realms/acme///  ')).toBe(
        'https://idp.example.com/realms/acme',
      )
    })

    it('preserves path case, non-default ports, query, hash, and credentials', () => {
      expect(normalizeIssuerForComparison('https://idp.example.com/Realms/Acme')).not.toBe(
        normalizeIssuerForComparison('https://idp.example.com/realms/acme'),
      )
      expect(normalizeIssuerForComparison('https://idp.example.com:8443')).toBe('https://idp.example.com:8443')
      expect(normalizeIssuerForComparison('https://idp.example.com?tenant=a')).not.toBe(
        normalizeIssuerForComparison('https://idp.example.com?tenant=b'),
      )
      expect(normalizeIssuerForComparison('https://user:pass@idp.example.com')).not.toBe(
        normalizeIssuerForComparison('https://idp.example.com'),
      )
    })

    it('falls back cleanly for empty or non-URL values', () => {
      expect(normalizeIssuerForComparison(null)).toBe('')
      expect(normalizeIssuerForComparison(undefined)).toBe('')
      expect(normalizeIssuerForComparison('   ')).toBe('')
      expect(normalizeIssuerForComparison('not-a-url///')).toBe('not-a-url')
    })
  })

  describe('normalizeClientIdForComparison', () => {
    it('trims surrounding whitespace while preserving case', () => {
      expect(normalizeClientIdForComparison('  Client-ABC  ')).toBe('Client-ABC')
      expect(normalizeClientIdForComparison('Client-ABC')).not.toBe(normalizeClientIdForComparison('client-abc'))
      expect(normalizeClientIdForComparison(null)).toBe('')
    })
  })

  describe('hasSsoIdentityChanged & requiresClientSecretReentry', () => {
    it('returns false when neither issuer nor clientId is supplied or both match normalized values', () => {
      expect(hasSsoIdentityChanged({
        currentIssuer: 'https://idp.example.com/realms/acme',
        currentClientId: 'client-1',
      })).toBe(false)

      expect(requiresClientSecretReentry({
        hasStoredSecret: true,
        currentIssuer: 'https://idp.example.com/realms/acme',
        currentClientId: 'client-1',
        nextIssuer: 'https://IDP.EXAMPLE.COM:443/realms/acme/',
        nextClientId: ' client-1 ',
      })).toBe(false)
    })

    it('returns true when issuer or clientId changes and a secret is stored', () => {
      expect(requiresClientSecretReentry({
        hasStoredSecret: true,
        currentIssuer: 'https://idp.example.com',
        currentClientId: 'client-1',
        nextIssuer: 'https://idp.attacker.example',
      })).toBe(true)

      expect(requiresClientSecretReentry({
        hasStoredSecret: true,
        currentIssuer: 'https://idp.example.com',
        currentClientId: 'client-1',
        nextClientId: 'client-2',
      })).toBe(true)
    })

    it('returns false when no secret is stored even if issuer or clientId changes', () => {
      expect(requiresClientSecretReentry({
        hasStoredSecret: false,
        currentIssuer: 'https://idp.example.com',
        currentClientId: 'client-1',
        nextIssuer: 'https://idp.other.example',
        nextClientId: 'client-2',
      })).toBe(false)
    })
  })
})

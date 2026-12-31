import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const warn = jest.fn()
const error = jest.fn()

jest.mock('../../logger', () => ({
  createLogger: () => ({
    child: () => ({
      warn: (...args: unknown[]) => warn(...args),
      error: (...args: unknown[]) => error(...args),
    }),
  }),
}))

import {
  assertEncryptionKeyPolicy,
  inspectTenantEncryptionSecret,
  isPublishedEncryptionKeyError,
  isPublishedFormsMasterKey,
  PUBLISHED_FORMS_MASTER_KEY_DIGESTS,
  PUBLISHED_KEY_RUNBOOK_URL,
  PUBLISHED_TENANT_KEY_DIGESTS,
  PublishedEncryptionKeyError,
  resetEncryptionKeyPolicyWarningsForTests,
} from '../keyPolicy'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const POLICY_SOURCE_PATH = path.resolve(__dirname, '../keyPolicy.ts')
const PRODUCTION_COMPOSE_PATH = path.join(REPO_ROOT, 'docker-compose.fullapp.yml')

// Refusal probes matching rows 1-7 (tenant keys) and rows 8-9 (forms master keys)
// from .ai/specs/GDPR/2026-11-16-runtime-encryption-key-guard.md.
// Literals live only here as test probes; policy source holds SHA-256 digests only.
const TENANT_KEY_PROBES = [
  'dev-tenant-encryption-fallback-key-32chars',
  'om-ephemeral-integration-fallback-key',
  'tc-customers-seed-001-derived-key',
  'installation-pepper-secret-value',
  'checkout-encryption-fallback-secret',
  'ci-standalone-test-fallback-key',
  'om-dev-tenant-encryption',
] as const

const FORMS_MASTER_KEY_HEX_PROBES = [
  '63692d657068656d6572616c2d746573742d666f726d732d6d61737465722d31',
  '6f6d2d657068656d6572616c2d696e746567726174696f6e2d666f726d732d31',
] as const

const STRONG_TENANT_KEY = 'q9xR4mL8vP2nK7wB5jH1tC6yF3zD0sA9gU4eW8iM'
const STRONG_FORMS_MASTER_KEY_HEX = '0123456789abcdef1032547698badcfe21436587a9cbed0f32547698badcfe10'

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

describe('keyPolicy', () => {
  beforeEach(() => {
    warn.mockClear()
    error.mockClear()
    resetEncryptionKeyPolicyWarningsForTests()
  })

  describe('digest sets and source hygiene', () => {
    it('contains none of the published probe literals or their base64 encodings in keyPolicy.ts', () => {
      const source = fs.readFileSync(POLICY_SOURCE_PATH, 'utf8')
      for (const probe of TENANT_KEY_PROBES) {
        expect(source).not.toContain(probe)
      }
      for (const hexProbe of FORMS_MASTER_KEY_HEX_PROBES) {
        const decoded = Buffer.from(hexProbe, 'hex')
        expect(source.toLowerCase()).not.toContain(hexProbe.toLowerCase())
        expect(source).not.toContain(decoded.toString('base64'))
        expect(source).not.toContain(decoded.toString('base64url'))
        expect(source).not.toContain(decoded.toString('utf8'))
      }
    })

    it('includes every digest from the production Compose preflight set in PUBLISHED_TENANT_KEY_DIGESTS', () => {
      const composeSource = fs.readFileSync(PRODUCTION_COMPOSE_PATH, 'utf8')
      const match = composeSource.match(/const published = new Set\(\[([^\]]+)\]\)/)
      expect(match).not.toBeNull()
      const composeDigests = Array.from(match![1].matchAll(/'([0-9a-f]{64})'/g), (item) => item[1])
      expect(composeDigests.length).toBeGreaterThanOrEqual(5)
      for (const digest of composeDigests) {
        expect(PUBLISHED_TENANT_KEY_DIGESTS.has(digest)).toBe(true)
      }
    })

    it('tracks all 7 tenant key digests and both forms master key digests', () => {
      expect(PUBLISHED_TENANT_KEY_DIGESTS.size).toBe(TENANT_KEY_PROBES.length)
      for (const probe of TENANT_KEY_PROBES) {
        expect(PUBLISHED_TENANT_KEY_DIGESTS.has(sha256Hex(probe))).toBe(true)
      }
      expect(PUBLISHED_FORMS_MASTER_KEY_DIGESTS.size).toBe(FORMS_MASTER_KEY_HEX_PROBES.length)
      for (const hexProbe of FORMS_MASTER_KEY_HEX_PROBES) {
        expect(PUBLISHED_FORMS_MASTER_KEY_DIGESTS.has(sha256Hex(Buffer.from(hexProbe, 'hex')))).toBe(true)
      }
    })
  })

  describe('inspectTenantEncryptionSecret', () => {
    it.each(TENANT_KEY_PROBES)('classifies published probe %# as published', (probe) => {
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: probe })).toBe('published')
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_KEY: probe })).toBe('published')
    })

    it('normalizes whitespace and surrounding single or double quotes like kms.ts', () => {
      const probe = TENANT_KEY_PROBES[0]
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: `  "${probe}"  ` })).toBe('published')
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: ` '${probe}' ` })).toBe('published')
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: `  "${STRONG_TENANT_KEY}"  ` })).toBe('ok')
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '  ""  ', TENANT_DATA_ENCRYPTION_KEY: STRONG_TENANT_KEY })).toBe('ok')
    })

    it('uses TENANT_DATA_ENCRYPTION_FALLBACK_KEY ahead of TENANT_DATA_ENCRYPTION_KEY', () => {
      expect(
        inspectTenantEncryptionSecret({
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: STRONG_TENANT_KEY,
          TENANT_DATA_ENCRYPTION_KEY: TENANT_KEY_PROBES[0],
        }),
      ).toBe('ok')
      expect(
        inspectTenantEncryptionSecret({
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: TENANT_KEY_PROBES[0],
          TENANT_DATA_ENCRYPTION_KEY: STRONG_TENANT_KEY,
        }),
      ).toBe('published')
    })

    it('classifies short or low-variety secrets as weak, including multi-byte UTF-8 boundaries', () => {
      // 31 ASCII bytes with > 8 distinct characters -> weak
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'aBcDeFgHiJkLmNoPqRsTuVwXyZ01234' })).toBe('weak')
      // >= 32 bytes but fewer than 8 distinct characters -> weak
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'a'.repeat(36) })).toBe('weak')
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'ab'.repeat(20) })).toBe('weak')
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'abcdefg'.repeat(6) })).toBe('weak')
      // 17 two-byte characters = 34 UTF-8 bytes, but only 1 distinct character -> weak
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '\u0105'.repeat(17) })).toBe('weak')
      // 15 two-byte characters = 30 UTF-8 bytes, 8 distinct characters -> weak
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '\u0105\u0119\u0107\u0142\u0144\u00f3\u015b\u017a\u0105\u0119\u0107\u0142\u0144\u00f3\u015b' })).toBe('weak')
      // 16 two-byte characters = 32 UTF-8 bytes, 8 distinct code points -> ok
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '\u0105\u0119\u0107\u0142\u0144\u00f3\u015b\u017a'.repeat(2) })).toBe('ok')
      // 8 four-byte emoji = 32 UTF-8 bytes, 8 distinct Unicode code points -> ok
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '\u{1F600}\u{1F601}\u{1F602}\u{1F603}\u{1F604}\u{1F605}\u{1F606}\u{1F607}' })).toBe('ok')
      // 7 four-byte emoji = 28 UTF-8 bytes, 7 distinct code points -> weak
      expect(inspectTenantEncryptionSecret({ TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '\u{1F600}\u{1F601}\u{1F602}\u{1F603}\u{1F604}\u{1F605}\u{1F606}' })).toBe('weak')
    })

    it('classifies missing secrets, partial Vault config, and disabled encryption as unset', () => {
      expect(inspectTenantEncryptionSecret({})).toBe('unset')
      expect(inspectTenantEncryptionSecret({ VAULT_ADDR: 'https://vault.example.test' })).toBe('unset')
      expect(inspectTenantEncryptionSecret({ VAULT_TOKEN: 's.fixture-token' })).toBe('unset')
      expect(
        inspectTenantEncryptionSecret({
          TENANT_DATA_ENCRYPTION: 'false',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: TENANT_KEY_PROBES[0],
        }),
      ).toBe('unset')
      expect(
        inspectTenantEncryptionSecret({
          TENANT_DATA_ENCRYPTION: '0',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: STRONG_TENANT_KEY,
        }),
      ).toBe('unset')
    })

    it('treats fully configured Vault or non-vault KMS driver without an env secret as ok', () => {
      expect(
        inspectTenantEncryptionSecret({
          VAULT_ADDR: 'https://vault.example.test',
          VAULT_TOKEN: 's.fixture-token',
        }),
      ).toBe('ok')
      expect(
        inspectTenantEncryptionSecret({
          VAULT_ADDR: 'https://vault.example.test',
          VAULT_TOKEN_FILE: '/run/secrets/vault-token',
        }),
      ).toBe('ok')
      expect(
        inspectTenantEncryptionSecret({
          OM_KMS_DRIVER: 'open-mercato/openbao',
        }),
      ).toBe('ok')
      // Explicit vault driver still requires Vault address and token
      expect(
        inspectTenantEncryptionSecret({
          OM_KMS_DRIVER: 'open-mercato/vault',
        }),
      ).toBe('unset')
    })

    it('never inspects TENANT_DATA_ENCRYPTION_OLD_KEY or LOOKUP_HASH_PEPPER', () => {
      expect(
        inspectTenantEncryptionSecret({
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: STRONG_TENANT_KEY,
          TENANT_DATA_ENCRYPTION_OLD_KEY: TENANT_KEY_PROBES[0],
          LOOKUP_HASH_PEPPER: TENANT_KEY_PROBES[3],
        }),
      ).toBe('ok')
      expect(
        inspectTenantEncryptionSecret({
          TENANT_DATA_ENCRYPTION_OLD_KEY: TENANT_KEY_PROBES[0],
          LOOKUP_HASH_PEPPER: TENANT_KEY_PROBES[3],
        }),
      ).toBe('unset')
    })
  })

  describe('isPublishedFormsMasterKey', () => {
    it.each(FORMS_MASTER_KEY_HEX_PROBES)('detects published forms master key probe %# in hex, uppercase hex, base64, and base64url', (hexProbe) => {
      const decoded = Buffer.from(hexProbe, 'hex')
      expect(isPublishedFormsMasterKey(hexProbe)).toBe(true)
      expect(isPublishedFormsMasterKey(`  ${hexProbe.toUpperCase()}  `)).toBe(true)
      expect(isPublishedFormsMasterKey(decoded.toString('base64'))).toBe(true)
      expect(isPublishedFormsMasterKey(decoded.toString('base64url'))).toBe(true)
    })

    it('returns false for non-published, empty, malformed, or wrong-length keys', () => {
      const strongBuf = Buffer.from(STRONG_FORMS_MASTER_KEY_HEX, 'hex')
      expect(isPublishedFormsMasterKey(STRONG_FORMS_MASTER_KEY_HEX)).toBe(false)
      expect(isPublishedFormsMasterKey(strongBuf.toString('base64'))).toBe(false)
      expect(isPublishedFormsMasterKey(undefined)).toBe(false)
      expect(isPublishedFormsMasterKey(null)).toBe(false)
      expect(isPublishedFormsMasterKey('')).toBe(false)
      expect(isPublishedFormsMasterKey('   ')).toBe(false)
      expect(isPublishedFormsMasterKey('not!valid!base64')).toBe(false)
      expect(isPublishedFormsMasterKey('0123456789abcdef')).toBe(false)
      expect(isPublishedFormsMasterKey(Buffer.alloc(31, 7).toString('base64'))).toBe(false)
      expect(isPublishedFormsMasterKey(Buffer.alloc(33, 7).toString('base64'))).toBe(false)
    })
  })

  describe('PublishedEncryptionKeyError', () => {
    it('brands errors via Symbol.for so cross-bundle copies are recognized without instanceof', () => {
      const err = new PublishedEncryptionKeyError('published_tenant_key', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(err).toBeInstanceOf(Error)
      expect(err).toBeInstanceOf(PublishedEncryptionKeyError)
      expect(err.name).toBe('PublishedEncryptionKeyError')
      expect(err.code).toBe('published_tenant_key')
      expect(err.envName).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(isPublishedEncryptionKeyError(err)).toBe(true)

      const foreignCopy = Object.assign(new Error('foreign'), {
        [Symbol.for('@open-mercato/shared/encryption/PublishedEncryptionKeyError')]: true,
        code: 'published_forms_master_key',
        envName: 'FORMS_ENCRYPTION_MASTER_KEY',
      })
      expect(foreignCopy instanceof PublishedEncryptionKeyError).toBe(false)
      expect(isPublishedEncryptionKeyError(foreignCopy)).toBe(true)

      expect(isPublishedEncryptionKeyError(new Error('plain'))).toBe(false)
      expect(isPublishedEncryptionKeyError({ name: 'PublishedEncryptionKeyError' })).toBe(false)
      expect(isPublishedEncryptionKeyError(null)).toBe(false)
      expect(isPublishedEncryptionKeyError('string')).toBe(false)
    })
  })

  describe('assertEncryptionKeyPolicy', () => {
    it('throws PublishedEncryptionKeyError in production for published tenant and forms keys without leaking secret material', () => {
      const tenantProbe = TENANT_KEY_PROBES[0]
      const tenantDigest = sha256Hex(tenantProbe)
      let thrown: unknown
      try {
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe,
        })
      } catch (err) {
        thrown = err
      }
      expect(isPublishedEncryptionKeyError(thrown)).toBe(true)
      const tenantErr = thrown as PublishedEncryptionKeyError
      expect(tenantErr.code).toBe('published_tenant_key')
      expect(tenantErr.envName).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(tenantErr.message).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(tenantErr.message).toContain('published in the Open Mercato repository')
      expect(tenantErr.message).toContain(PUBLISHED_KEY_RUNBOOK_URL)
      expect(tenantErr.message).toContain('do not generate a new key over existing data')
      expect(tenantErr.message).not.toContain(tenantProbe)
      expect(tenantErr.message).not.toContain(tenantDigest)
      expect(tenantErr.message).not.toContain(String(tenantProbe.length))

      const legacyProbe = TENANT_KEY_PROBES[6]
      const legacyDigest = sha256Hex(legacyProbe)
      let legacyThrown: unknown
      try {
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          TENANT_DATA_ENCRYPTION_KEY: legacyProbe,
        })
      } catch (err) {
        legacyThrown = err
      }
      expect(isPublishedEncryptionKeyError(legacyThrown)).toBe(true)
      const legacyErr = legacyThrown as PublishedEncryptionKeyError
      expect(legacyErr.code).toBe('published_tenant_key')
      expect(legacyErr.envName).toBe('TENANT_DATA_ENCRYPTION_KEY')
      expect(legacyErr.message).toContain('TENANT_DATA_ENCRYPTION_KEY')
      expect(legacyErr.message).not.toContain(legacyProbe)
      expect(legacyErr.message).not.toContain(legacyDigest)
      expect(legacyErr.message).not.toContain(String(legacyProbe.length))

      const formsHexProbe = FORMS_MASTER_KEY_HEX_PROBES[0]
      const formsB64Probe = Buffer.from(formsHexProbe, 'hex').toString('base64')
      const formsDigest = sha256Hex(Buffer.from(formsHexProbe, 'hex'))
      let formsThrown: unknown
      try {
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: STRONG_TENANT_KEY,
          FORMS_ENCRYPTION_MASTER_KEY: formsB64Probe,
        })
      } catch (err) {
        formsThrown = err
      }
      expect(isPublishedEncryptionKeyError(formsThrown)).toBe(true)
      const formsErr = formsThrown as PublishedEncryptionKeyError
      expect(formsErr.code).toBe('published_forms_master_key')
      expect(formsErr.envName).toBe('FORMS_ENCRYPTION_MASTER_KEY')
      expect(formsErr.message).toContain('FORMS_ENCRYPTION_MASTER_KEY')
      expect(formsErr.message).toContain(PUBLISHED_KEY_RUNBOOK_URL)
      expect(formsErr.message).toContain('do not generate a new key over existing data')
      expect(formsErr.message).not.toContain(formsHexProbe)
      expect(formsErr.message).not.toContain(formsB64Probe)
      expect(formsErr.message).not.toContain(formsDigest)
      expect(formsErr.message).not.toContain(String(formsB64Probe.length))
    })

    it('rejects weak tenant secrets in production and warns once for unset secrets without leaking secret material', () => {
      const weakSecret = 'short-weak-secret-19'
      const weakDigest = sha256Hex(weakSecret)

      let weakThrown: unknown
      try {
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: weakSecret,
        })
      } catch (err) {
        weakThrown = err
      }
      expect(isPublishedEncryptionKeyError(weakThrown)).toBe(true)
      const weakErr = weakThrown as PublishedEncryptionKeyError
      expect(weakErr.code).toBe('weak_tenant_key')
      expect(weakErr.envName).toBe('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(weakErr.message).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(weakErr.message).toContain('do not generate a new key over existing data')
      expect(weakErr.message).not.toContain(weakSecret)
      expect(weakErr.message).not.toContain(weakDigest)
      expect(weakErr.message).not.toContain(String(weakSecret.length))

      warn.mockClear()
      resetEncryptionKeyPolicyWarningsForTests()

      assertEncryptionKeyPolicy({ NODE_ENV: 'production' })
      assertEncryptionKeyPolicy({ NODE_ENV: 'production' })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(error).not.toHaveBeenCalled()
    })

    it('stays silent in production when keys are valid', () => {
      expect(() =>
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: STRONG_TENANT_KEY,
          FORMS_ENCRYPTION_MASTER_KEY: STRONG_FORMS_MASTER_KEY_HEX,
        }),
      ).not.toThrow()
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    })

    it('honours OM_ALLOW_PUBLISHED_DEV_KEY=1 in production by logging one error line instead of throwing', () => {
      const tenantProbe = TENANT_KEY_PROBES[0]
      const tenantDigest = sha256Hex(tenantProbe)
      const formsProbe = FORMS_MASTER_KEY_HEX_PROBES[1]
      const formsDigest = sha256Hex(Buffer.from(formsProbe, 'hex'))

      expect(() =>
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          OM_ALLOW_PUBLISHED_DEV_KEY: '1',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe,
        }),
      ).not.toThrow()
      expect(() =>
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          OM_ALLOW_PUBLISHED_DEV_KEY: '1',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe,
        }),
      ).not.toThrow()
      expect(error).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalled()
      const tenantEscapeMessage = String(error.mock.calls[0]?.[0] ?? '')
      expect(tenantEscapeMessage).toContain('OM_ALLOW_PUBLISHED_DEV_KEY')
      expect(tenantEscapeMessage).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(tenantEscapeMessage).toContain(PUBLISHED_KEY_RUNBOOK_URL)
      expect(tenantEscapeMessage).not.toContain(tenantProbe)
      expect(tenantEscapeMessage).not.toContain(tenantDigest)
      expect(tenantEscapeMessage).not.toContain(String(tenantProbe.length))

      expect(() =>
        assertEncryptionKeyPolicy({
          NODE_ENV: 'production',
          OM_ALLOW_PUBLISHED_DEV_KEY: '1',
          TENANT_DATA_ENCRYPTION_FALLBACK_KEY: STRONG_TENANT_KEY,
          FORMS_ENCRYPTION_MASTER_KEY: formsProbe,
        }),
      ).not.toThrow()
      expect(error).toHaveBeenCalledTimes(2)
      const formsEscapeMessage = String(error.mock.calls[1]?.[0] ?? '')
      expect(formsEscapeMessage).toContain('OM_ALLOW_PUBLISHED_DEV_KEY')
      expect(formsEscapeMessage).toContain('FORMS_ENCRYPTION_MASTER_KEY')
      expect(formsEscapeMessage).not.toContain(formsProbe)
      expect(formsEscapeMessage).not.toContain(formsDigest)
    })

    it('warns once outside production for published keys and stays silent for weak or unset secrets', () => {
      const tenantProbe = TENANT_KEY_PROBES[1]
      const formsProbe = FORMS_MASTER_KEY_HEX_PROBES[1]

      assertEncryptionKeyPolicy({
        NODE_ENV: 'development',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe,
      })
      assertEncryptionKeyPolicy({
        NODE_ENV: 'development',
        TENANT_DATA_ENCRYPTION_FALLBACK_KEY: tenantProbe,
      })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(error).not.toHaveBeenCalled()
      const devTenantWarn = String(warn.mock.calls[0]?.[0] ?? '')
      expect(devTenantWarn).toContain('TENANT_DATA_ENCRYPTION_FALLBACK_KEY')
      expect(devTenantWarn).toContain(PUBLISHED_KEY_RUNBOOK_URL)
      expect(devTenantWarn).not.toContain(tenantProbe)
      expect(devTenantWarn).not.toContain(sha256Hex(tenantProbe))

      assertEncryptionKeyPolicy({
        NODE_ENV: 'test',
        FORMS_ENCRYPTION_MASTER_KEY: formsProbe,
      })
      assertEncryptionKeyPolicy({
        NODE_ENV: 'test',
        FORMS_ENCRYPTION_MASTER_KEY: formsProbe,
      })
      expect(warn).toHaveBeenCalledTimes(2)
      expect(String(warn.mock.calls[1]?.[0] ?? '')).toContain('FORMS_ENCRYPTION_MASTER_KEY')

      warn.mockClear()
      resetEncryptionKeyPolicyWarningsForTests()

      assertEncryptionKeyPolicy({ NODE_ENV: 'development', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'too-short' })
      assertEncryptionKeyPolicy({ NODE_ENV: 'development' })
      assertEncryptionKeyPolicy({})
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    })
  })
})

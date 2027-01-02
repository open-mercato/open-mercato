import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildEncryptionAad, decryptWithAesGcm, encryptWithAesGcm, generateDek, hashForLookup } from '../aes'
import {
  containsEmbeddedEncryptedPayloadShape,
  containsEncryptedPayloadShape,
} from '../inputGuard'
import { clearSecretEnvCacheForTests, preloadSecretEnvFiles, readSecretEnv } from '../../env/secretEnv'
import { deriveStaffSignInAttemptId } from '../../events/staff-sign-in'
import { LOG_REDACT_CENSOR, redactLogData, redactLogString } from '../../logger/redact'
import { assertJwtSecretPolicy, isUnsafeJwtSecret } from '../../auth/jwt'
import { findHandTypedSecretHeaders, isSensitiveWebhookHeaderName } from '../../webhooks/secret-headers'

describe('security hardening regressions', () => {
  describe('ciphertext input guard & v2 AAD', () => {
    it('detects v1 and v2 ciphertext envelopes at any depth while allowing normal text', () => {
      const dek = generateDek()
      const v1 = encryptWithAesGcm('secret-value', dek).raw
      const aad = buildEncryptionAad({ keyId: 'tenant-1', entityId: 'webhooks:webhook_entity', field: 'secret' })
      const v2 = encryptWithAesGcm('secret-value', dek, { aad }).raw

      expect(containsEncryptedPayloadShape(v1)).toBe(true)
      expect(containsEncryptedPayloadShape(`  ${v1}\n`)).toBe(true)
      expect(containsEncryptedPayloadShape(v2)).toBe(true)
      expect(containsEncryptedPayloadShape(` ${v2} `)).toBe(true)
      expect(containsEncryptedPayloadShape({ profile: { displayName: v1 } })).toBe(true)
      expect(containsEncryptedPayloadShape({ items: [{ note: v2 }] })).toBe(true)
      expect(containsEncryptedPayloadShape({ profile: { displayName: 'Jane Doe', note: 'a:b:c:v1' } })).toBe(false)

      const otherAad = buildEncryptionAad({ keyId: 'tenant-1', entityId: 'customer_accounts:customer_user', field: 'display_name' })
      expect(decryptWithAesGcm(v2, dek, { aad })).toBe('secret-value')
      expect(decryptWithAesGcm(v2, dek, { aad: otherAad })).toBeNull()
      expect(decryptWithAesGcm(v2, dek)).toBeNull()
    })
  })

  describe('file-based secret environment loader (*_FILE)', () => {
    it('preloads supported secrets without reading unrelated metadata files', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-secret-preload-'))
      clearSecretEnvCacheForTests()
      try {
        const filePath = path.join(dir, 'jwt-secret')
        fs.writeFileSync(filePath, 'synthetic-mounted-secret\n')
        await expect(preloadSecretEnvFiles({
          JWT_SECRET_FILE: filePath,
          CEZ_TEST_COMMAND_FILE: path.join(dir, 'absent-command'),
          CLAUDE_ENV_FILE: path.join(dir, 'absent-metadata'),
        })).resolves.toBeUndefined()
        const readSpy = jest.spyOn(fs, 'readFileSync')
        try {
          expect(readSecretEnv('JWT_SECRET', { JWT_SECRET_FILE: filePath })).toBe('synthetic-mounted-secret')
          expect(readSpy).not.toHaveBeenCalled()
        } finally {
          readSpy.mockRestore()
        }
      } finally {
        clearSecretEnvCacheForTests()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('preserves direct-secret precedence and rejects missing active secret files', async () => {
      const missing = path.join(os.tmpdir(), 'om-secret-preload-missing', 'jwt')
      await expect(preloadSecretEnvFiles({ JWT_SECRET: 'synthetic-direct-secret', JWT_SECRET_FILE: missing })).resolves.toBeUndefined()
      await expect(preloadSecretEnvFiles({ JWT_SECRET_FILE: missing })).rejects.toThrow(/JWT_SECRET_FILE/)
    })

    it('reads secrets from *_FILE and trims trailing newlines, preferring direct env when set', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-secret-env-'))
      try {
        const filePath = path.join(dir, 'secret.txt')
        fs.writeFileSync(filePath, 'super-secret-from-file\n', { mode: 0o600 })
        expect(readSecretEnv('TEST_SECRET', { TEST_SECRET_FILE: filePath })).toBe('super-secret-from-file')
        expect(readSecretEnv('TEST_SECRET', { TEST_SECRET: 'direct-secret', TEST_SECRET_FILE: filePath })).toBe('direct-secret')
        expect(() => readSecretEnv('TEST_SECRET', { TEST_SECRET_FILE: path.join(dir, 'missing.txt') })).toThrow(/TEST_SECRET_FILE/)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('deep case-insensitive log redaction', () => {
    it('redacts secret keys at arbitrary nesting, case variations, inline tokens, and Error URLs while keeping token counters', () => {
      const redisErr = Object.assign(
        new Error('connect ECONNREFUSED redis://default:s3cr3tPass@redis.internal:6379'),
        { config: { headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123' } } },
      )
      const sharedMeta = { status: 'passed', bypass: false }
      const redacted = redactLogData({
        accessToken: 'tok-1',
        apiKey: 'omk_01234567.0123456789abcdef0123456789abcdef',
        apiKeyId: 'key-id-123',
        apiKeyPrefix: 'omk_01234567',
        dekVersion: 2,
        passed: true,
        bypassCache: true,
        first: sharedMeta,
        second: sharedMeta,
        clientSecret: 'cs-1',
        headers: { Authorization: 'Bearer secret-token' },
        credentials: { refreshToken: 'rt-1', nested: { deep: { password: 'pw-1' } } },
        err: redisErr,
        input_tokens: 120,
        output_tokens: 45,
        tokenCount: 165,
      })

      expect(redacted.accessToken).toBe(LOG_REDACT_CENSOR)
      expect(redacted.apiKey).toBe(LOG_REDACT_CENSOR)
      expect(redacted.apiKeyId).toBe('key-id-123')
      expect(redacted.apiKeyPrefix).toBe('omk_01234567')
      expect(redacted.dekVersion).toBe(2)
      expect(redacted.passed).toBe(true)
      expect(redacted.bypassCache).toBe(true)
      expect(redacted.first).toEqual({ status: 'passed', bypass: false })
      expect(redacted.second).toEqual({ status: 'passed', bypass: false })
      expect(redacted.clientSecret).toBe(LOG_REDACT_CENSOR)
      expect(redacted.headers.Authorization).toBe(LOG_REDACT_CENSOR)
      expect(redacted.credentials).toBe(LOG_REDACT_CENSOR)
      expect(redacted.err.message).not.toContain('s3cr3tPass')
      expect(redacted.err.message).toContain('redis://default:[Redacted]@redis.internal:6379')
      expect((redacted.err as unknown as { config: { headers: { Authorization: string } } }).config.headers.Authorization).toBe(LOG_REDACT_CENSOR)
      expect(redacted.input_tokens).toBe(120)
      expect(redacted.output_tokens).toBe(45)
      expect(redacted.tokenCount).toBe(165)
      expect(redactLogString('Stripe key sk_live_1234567890abcdef1234 leaked')).toBe('Stripe key [Redacted] leaked')
      expect(redactLogString('Header Token abcdef1234567890 sent')).toBe('Header Token [Redacted] sent')
      expect(redactLogString('HTTP 400: {"access_token": "live_secret", "client_secret": "cs_123"}')).toBe(
        'HTTP 400: {"access_token":"[Redacted]", "client_secret":"[Redacted]"}',
      )
    })
  })

  describe('derived sign-in attempt ID', () => {
    it('derives a deterministic UUIDv5 that never exposes the raw session ID', () => {
      const sessionId = '11111111-2222-4333-8444-555555555555'
      const derived = deriveStaffSignInAttemptId(sessionId)
      expect(derived).not.toBe(sessionId)
      expect(derived).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(deriveStaffSignInAttemptId(sessionId)).toBe(derived)
      expect(deriveStaffSignInAttemptId('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')).not.toBe(derived)
    })
  })

  describe('published signing secret production guard', () => {
    const savedEnv = { ...process.env }
    afterEach(() => {
      process.env = { ...savedEnv }
    })

    it('flags published repo dev/CI JWT and AUTH secrets and blocks them in production', () => {
      for (const published of [
        'devcontainer-jwt-secret-do-not-use-in-prod',
        'ci-ephemeral-test-jwt-secret-32-chars-min',
        'ci-standalone-test-jwt-secret-32-chars-min',
        'om-ephemeral-integration-jwt-secret',
        'change-me-dev-auth-secret',
      ]) {
        expect(isUnsafeJwtSecret(published)).toBe(true)
      }

      process.env.NODE_ENV = 'production'
      process.env.JWT_SECRET = 'valid-unique-production-jwt-secret-0123456789'
      process.env.AUTH_SECRET = 'change-me-dev-auth-secret'
      expect(() => assertJwtSecretPolicy()).toThrow(/AUTH_SECRET/)
    })
  })

  describe('file-based lookup pepper & webhook header classification', () => {
    const savedEnv = { ...process.env }
    afterEach(() => {
      process.env = { ...savedEnv }
      clearSecretEnvCacheForTests()
    })

    it('uses TENANT_DATA_ENCRYPTION_FALLBACK_KEY_FILE for keyed v2 lookup hashes', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-lookup-pepper-'))
      try {
        const keyFile = path.join(dir, 'fallback-key')
        fs.writeFileSync(keyFile, 'file-based-fallback-pepper-secret-0123456789\n')
        delete process.env.LOOKUP_HASH_PEPPER
        delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
        delete process.env.TENANT_DATA_ENCRYPTION_KEY
        process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY_FILE = keyFile
        await preloadSecretEnvFiles(process.env)
        const digest = hashForLookup('ada@example.test', 'auth:user.email')
        expect(digest.startsWith('v2:')).toBe(true)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('allows benign operational headers like Idempotency-Key while still flagging literal credential headers', () => {
      expect(isSensitiveWebhookHeaderName('Idempotency-Key')).toBe(false)
      expect(isSensitiveWebhookHeaderName('X-Idempotency-Key')).toBe(false)
      expect(isSensitiveWebhookHeaderName('X-Api-Key')).toBe(true)
      expect(isSensitiveWebhookHeaderName('Authorization')).toBe(true)
      expect(
        findHandTypedSecretHeaders({
          'Idempotency-Key': 'req-12345',
          'X-Api-Key': 'sk_live_literal',
          Authorization: 'Bearer {{secret.my_int.token}}',
        }),
      ).toEqual(['X-Api-Key'])
    })

    it('detects embedded ciphertext envelopes across >1 MiB padded JSON/form bodies and URL-encoded strings', () => {
      const dek = generateDek()
      const env = encryptWithAesGcm('secret-payload', dek).raw
      const padding = 'a'.repeat(1024 * 1024 + 4096)
      const largeJson = JSON.stringify({ pad: padding, field: env })
      expect(largeJson.length).toBeGreaterThan(1024 * 1024)
      expect(containsEmbeddedEncryptedPayloadShape(largeJson)).toBe(true)

      const urlEncoded = `pad=${padding}&field=${encodeURIComponent(env)}`
      expect(containsEmbeddedEncryptedPayloadShape(urlEncoded)).toBe(true)

      const jsonEscaped = JSON.stringify({ field: env }).replace(/\//g, '\\/')
      expect(containsEmbeddedEncryptedPayloadShape(jsonEscaped)).toBe(true)

      expect(containsEmbeddedEncryptedPayloadShape(JSON.stringify({ pad: 'hello:world:test:v1' }))).toBe(false)
    })
  })
})

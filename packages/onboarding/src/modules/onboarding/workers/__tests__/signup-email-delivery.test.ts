/** @jest-environment node */
import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { clearRegisteredLocales, registerLocales, restrictLocales } from '@open-mercato/shared/lib/i18n/locale-registry'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'

const mockFindOneWithDecryption = jest.fn()
const mockSendEmail = jest.fn()
const mockLoadDictionary = jest.fn(async (_locale: string) => ({} as Record<string, string>))
const mockGetSecurityEmailBaseUrl = jest.fn(() => 'https://app.example.com')

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => mockSendEmail(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: (locale: string) => mockLoadDictionary(locale),
}))

jest.mock('@open-mercato/shared/lib/url', () => ({
  getSecurityEmailBaseUrl: () => mockGetSecurityEmailBaseUrl(),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  User: class User {},
}))

import {
  ONBOARDING_SIGNUP_EMAIL_CONCURRENCY,
  ONBOARDING_SIGNUP_EMAIL_QUEUE,
  ONBOARDING_SIGNUP_EMAIL_WORKER_ID,
} from '../../lib/signup-email-queue'
import handle, { metadata } from '../signup-email-delivery'

const REQUESTED_AT = new Date('2026-12-21T11:00:00.000Z')
const BASE_URL = 'https://app.example.com'

type RenderedNode = { props?: { href?: unknown; children?: unknown } }

function collectStrings(node: unknown, into: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return into
  if (typeof node === 'string' || typeof node === 'number') {
    into.push(String(node))
    return into
  }
  if (Array.isArray(node)) {
    for (const child of node) collectStrings(child, into)
    return into
  }
  if (typeof node === 'object') {
    const props = (node as RenderedNode).props
    if (!props) return into
    if (typeof props.href === 'string') into.push(props.href)
    collectStrings(props.children, into)
  }
  return into
}

function makeJob(payload: unknown): QueuedJob<unknown> {
  return {
    id: 'job-1',
    payload,
    createdAt: REQUESTED_AT.toISOString(),
  } as QueuedJob<unknown>
}

function makeCtx(em: unknown) {
  const resolve = jest.fn((name: string, options?: { allowUnregistered?: boolean }) => {
    if (name === 'em') return em
    if (options?.allowUnregistered) return undefined
    throw new Error(`[internal] unexpected resolve(${name})`)
  })
  return {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: ONBOARDING_SIGNUP_EMAIL_QUEUE,
    resolve,
  }
}

function makeEm(overrides: { nativeUpdate?: jest.Mock } = {}) {
  const nativeUpdate = overrides.nativeUpdate ?? jest.fn().mockResolvedValue(1)
  const forkedEm = { nativeUpdate } as unknown as EntityManager
  const fork = jest.fn(() => forkedEm)
  return { rootEm: { fork } as unknown as EntityManager, fork, nativeUpdate }
}

function pendingRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: 'req-1',
    email: 'new-user@example.com',
    firstName: 'Ada',
    lastName: 'Lovelace',
    organizationName: 'Analytical Engines',
    status: 'pending',
    tokenHash: 'initial-token-hash',
    marketingConsent: false,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    lastEmailSentAt: REQUESTED_AT,
    deletedAt: null,
    ...overrides,
  }
}

describe('onboarding signup-email-delivery worker', () => {
  const originalAdminEmail = process.env.ADMIN_EMAIL

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.ADMIN_EMAIL
    mockLoadDictionary.mockImplementation(async () => ({}))
    mockGetSecurityEmailBaseUrl.mockReturnValue(BASE_URL)
    mockSendEmail.mockResolvedValue(undefined)
  })

  afterEach(() => {
    registerTelemetryErrorReporter(null)
    restrictLocales(null)
    clearRegisteredLocales()
    if (originalAdminEmail === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = originalAdminEmail
  })

  it('declares queue metadata with concurrency 5', () => {
    expect(metadata).toEqual({
      queue: ONBOARDING_SIGNUP_EMAIL_QUEUE,
      id: ONBOARDING_SIGNUP_EMAIL_WORKER_ID,
      concurrency: ONBOARDING_SIGNUP_EMAIL_CONCURRENCY,
    })
  })

  it('ignores malformed payloads without resolving em or sending email', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-bad',
      attemptNumber: 1,
      queueName: ONBOARDING_SIGNUP_EMAIL_QUEUE,
      resolve,
    }

    for (const payload of [null, undefined, {}, { kind: 'other' }, { kind: 'verification', requestId: 'r1', locale: 'en', requestedAt: 'bad' }]) {
      await expect(handle(makeJob(payload), ctx)).resolves.toBeUndefined()
    }

    expect(resolve).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  describe('existing-account-notice', () => {
    it('loads the user under trusted scope and sends a neutral default-locale email', async () => {
      const { rootEm, fork } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: 'user-1',
        email: 'owner@example.com',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      mockLoadDictionary.mockResolvedValueOnce({
        'onboarding.existingAccountEmail.heading': 'Default locale heading',
      })

      await handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(fork).toHaveBeenCalledTimes(1)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { id: 'user-1', deletedAt: null, tenantId: 'tenant-1' },
        undefined,
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      expect(mockLoadDictionary).toHaveBeenCalledWith('en')
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      const mail = mockSendEmail.mock.calls[0]?.[0]
      expect(mail.to).toBe('owner@example.com')
      expect(mail.tenantId).toBeUndefined()
      const rendered = collectStrings(mail.react)
      expect(rendered).toContain(`${BASE_URL}/login`)
      expect(rendered).toContain('Default locale heading')
    })

    it('refuses to send when the loaded user tenant or organization mismatches the payload scope', async () => {
      const { rootEm } = makeEm()
      mockFindOneWithDecryption
        .mockResolvedValueOnce({ id: 'user-1', email: 'owner@example.com', tenantId: 'tenant-2', organizationId: 'org-1' })
        .mockResolvedValueOnce({ id: 'user-1', email: 'owner@example.com', tenantId: 'tenant-1', organizationId: 'org-2' })
        .mockResolvedValueOnce({ id: 'user-1', email: 'owner@example.com', tenantId: 'tenant-1', organizationId: 'org-1' })

      await handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      await handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      await handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: null,
        organizationId: null,
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('skips deleted or missing users and empty emails', async () => {
      const { rootEm } = makeEm()
      mockFindOneWithDecryption
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'user-1', email: '   ', tenantId: null, organizationId: null })

      await handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: null,
        organizationId: null,
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      await handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: null,
        organizationId: null,
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('reports and rethrows encryption unavailability so the queue retries safely', async () => {
      const reportError = jest.fn()
      registerTelemetryErrorReporter(reportError)
      const { rootEm } = makeEm()
      mockFindOneWithDecryption.mockRejectedValueOnce(new EncryptionUnavailableError())

      await expect(handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))).rejects.toBeInstanceOf(EncryptionUnavailableError)

      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        expect.any(EncryptionUnavailableError),
        expect.objectContaining({ module: 'onboarding', code: 'onboarding.signup_email_encryption_unavailable' }),
      )
    })

    it('reports and rethrows sendEmail failure so the queue retries', async () => {
      const reportError = jest.fn()
      registerTelemetryErrorReporter(reportError)
      const { rootEm } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce({
        id: 'user-1',
        email: 'owner@example.com',
        tenantId: null,
        organizationId: null,
      })
      mockSendEmail.mockRejectedValueOnce(new Error('smtp down'))

      await expect(handle(makeJob({
        kind: 'existing-account-notice',
        userId: 'user-1',
        tenantId: null,
        organizationId: null,
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))).rejects.toThrow('smtp down')

      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'smtp down' }),
        expect.objectContaining({ module: 'onboarding', code: 'onboarding.existing_account_notice_email_failed' }),
      )
    })
  })

  describe('verification', () => {
    it('mints a fresh token inside the worker, atomically updates tokenHash, and sends in the requested locale', async () => {
      const { rootEm, nativeUpdate } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce(pendingRequest({ marketingConsent: true }))
      mockLoadDictionary.mockResolvedValueOnce({
        'onboarding.email.heading': 'Witamy',
      })

      await handle(makeJob({
        kind: 'verification',
        requestId: 'req-1',
        locale: 'pl',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockLoadDictionary).toHaveBeenCalledWith('pl')
      expect(nativeUpdate).toHaveBeenCalledTimes(1)
      const [, where, updateData] = nativeUpdate.mock.calls[0]
      expect(where).toMatchObject({
        id: 'req-1',
        status: 'pending',
        tokenHash: 'initial-token-hash',
        lastEmailSentAt: REQUESTED_AT,
        deletedAt: null,
      })
      expect(updateData.tokenHash).toMatch(/^[a-f0-9]{64}$/)

      const mail = mockSendEmail.mock.calls[0]?.[0]
      expect(mail.to).toBe('new-user@example.com')
      expect(mail.tenantId).toBeUndefined()
      const rendered = collectStrings(mail.react)
      const verifyLink = rendered.find((text) => text.startsWith(`${BASE_URL}/api/onboarding/onboarding/verify?token=`))
      expect(verifyLink).toBeDefined()
      const rawToken = new URL(verifyLink!).searchParams.get('token')!
      expect(createHash('sha256').update(rawToken).digest('hex')).toBe(updateData.tokenHash)
      expect(rendered).toContain('Witamy')
      expect(rendered).toContain('Marketing consent: Yes')
      // Unverified confirmation mail must not echo untrusted submitter names or organization text (#13976).
      const renderedText = rendered.join(' ')
      expect(renderedText).not.toContain('Ada')
      expect(renderedText).not.toContain('Analytical Engines')
    })

    it('omits untrusted submitter free text and phishing sentences from unverified confirmation mail (#13976)', async () => {
      const { rootEm } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce(pendingRequest({
        firstName: 'Urgent Security Alert',
        organizationName: 'Your account is locked, visit example.org/unlock',
      }))

      await handle(makeJob({
        kind: 'verification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      const renderedText = collectStrings(mockSendEmail.mock.calls[0]?.[0].react).join(' ')
      expect(renderedText).toContain('Hello,')
      expect(renderedText).toContain('finish setting up your Open Mercato workspace.')
      expect(renderedText).not.toContain('Urgent Security Alert')
      expect(renderedText).not.toContain('Your account is locked')
      expect(renderedText).not.toContain('example.org')
    })

    it('falls back to default locale when the queued locale is unsupported', async () => {
      restrictLocales(['en', 'pl'])
      const { rootEm } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce(pendingRequest())

      await handle(makeJob({
        kind: 'verification',
        requestId: 'req-1',
        locale: 'de',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockLoadDictionary).toHaveBeenCalledWith('en')
    })

    it('skips missing, deleted, non-pending, expired, superseded, or lost-CAS requests idempotently', async () => {
      const { rootEm, nativeUpdate } = makeEm()
      mockFindOneWithDecryption
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(pendingRequest({ deletedAt: new Date() }))
        .mockResolvedValueOnce(pendingRequest({ status: 'completed' }))
        .mockResolvedValueOnce(pendingRequest({ expiresAt: new Date(Date.now() - 1000) }))
        .mockResolvedValueOnce(pendingRequest({ lastEmailSentAt: new Date(REQUESTED_AT.getTime() + 60_000) }))
        .mockResolvedValueOnce(pendingRequest())
      nativeUpdate.mockResolvedValueOnce(0)

      for (let i = 0; i < 6; i += 1) {
        await handle(makeJob({
          kind: 'verification',
          requestId: 'req-1',
          locale: 'en',
          requestedAt: REQUESTED_AT.toISOString(),
        }), makeCtx(rootEm))
      }

      expect(nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('does not rotate tokenHash and rethrows on encryption unavailability', async () => {
      const reportError = jest.fn()
      registerTelemetryErrorReporter(reportError)
      const { rootEm, nativeUpdate } = makeEm()
      mockFindOneWithDecryption.mockRejectedValueOnce(new EncryptionUnavailableError())

      await expect(handle(makeJob({
        kind: 'verification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))).rejects.toBeInstanceOf(EncryptionUnavailableError)

      expect(nativeUpdate).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(
        expect.any(EncryptionUnavailableError),
        expect.objectContaining({ module: 'onboarding', code: 'onboarding.signup_email_encryption_unavailable' }),
      )
    })

    it('retries cleanly after a transient sendEmail failure with a freshly minted token', async () => {
      const { rootEm, nativeUpdate } = makeEm()
      let currentTokenHash = 'initial-token-hash'
      nativeUpdate.mockImplementation(async (_entity: unknown, _where: unknown, data: { tokenHash: string }) => {
        currentTokenHash = data.tokenHash
        return 1
      })
      mockFindOneWithDecryption.mockImplementation(async () => pendingRequest({ tokenHash: currentTokenHash }))
      mockSendEmail
        .mockRejectedValueOnce(new Error('smtp timeout'))
        .mockResolvedValueOnce(undefined)

      const job = makeJob({
        kind: 'verification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      })

      await expect(handle(job, makeCtx(rootEm))).rejects.toThrow('smtp timeout')
      const hashAfterAttempt1 = currentTokenHash
      await expect(handle(job, makeCtx(rootEm))).resolves.toBeUndefined()

      expect(nativeUpdate).toHaveBeenCalledTimes(2)
      expect(nativeUpdate.mock.calls[1][1].tokenHash).toBe(hashAfterAttempt1)
      expect(currentTokenHash).not.toBe(hashAfterAttempt1)
      const secondLink = collectStrings(mockSendEmail.mock.calls[1]?.[0].react)
        .find((text) => text.startsWith(`${BASE_URL}/api/onboarding/onboarding/verify?token=`))!
      expect(createHash('sha256').update(new URL(secondLink).searchParams.get('token')!).digest('hex')).toBe(currentTokenHash)
    })
  })

  describe('admin-notification', () => {
    it('skips when ADMIN_EMAIL is unset', async () => {
      const { rootEm } = makeEm()
      delete process.env.ADMIN_EMAIL

      await handle(makeJob({
        kind: 'admin-notification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('sends to ADMIN_EMAIL even if the request already completed verification', async () => {
      process.env.ADMIN_EMAIL = 'admin@example.com'
      const { rootEm } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce(pendingRequest({ status: 'completed', marketingConsent: true }))

      await handle(makeJob({
        kind: 'admin-notification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      const mail = mockSendEmail.mock.calls[0]?.[0]
      expect(mail.to).toBe('admin@example.com')
      expect(mail.subject).toBe('New self-service onboarding request')
      const rendered = collectStrings(mail.react)
      expect(rendered.some((text) => text.includes('new-user@example.com'))).toBe(true)
      expect(rendered).toContain('Marketing consent: Yes')
    })

    it('redacts unsafe legacy name/organization values in admin notification emails', async () => {
      process.env.ADMIN_EMAIL = 'admin@example.com'
      const { rootEm } = makeEm()
      mockFindOneWithDecryption.mockResolvedValueOnce(pendingRequest({
        firstName: 'Click https://evil.example',
        lastName: 'Doe\r\nBcc: victim@example.com',
        organizationName: 'Your account is locked, visit example.org/unlock',
      }))

      await handle(makeJob({
        kind: 'admin-notification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      }), makeCtx(rootEm))

      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      const renderedText = collectStrings(mockSendEmail.mock.calls[0]?.[0].react).join(' ')
      expect(renderedText).toContain('new-user@example.com')
      expect(renderedText).not.toContain('evil.example')
      expect(renderedText).not.toContain('example.org')
      expect(renderedText).not.toContain('Bcc:')
    })

    it('skips deleted or superseded requests', async () => {
      process.env.ADMIN_EMAIL = 'admin@example.com'
      const { rootEm } = makeEm()
      mockFindOneWithDecryption
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(pendingRequest({ deletedAt: new Date() }))
        .mockResolvedValueOnce(pendingRequest({ lastEmailSentAt: new Date(REQUESTED_AT.getTime() + 1000) }))

      for (let i = 0; i < 3; i += 1) {
        await handle(makeJob({
          kind: 'admin-notification',
          requestId: 'req-1',
          locale: 'en',
          requestedAt: REQUESTED_AT.toISOString(),
        }), makeCtx(rootEm))
      }

      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('reports and rethrows sendEmail failure and encryption unavailability', async () => {
      process.env.ADMIN_EMAIL = 'admin@example.com'
      const reportError = jest.fn()
      registerTelemetryErrorReporter(reportError)
      const { rootEm } = makeEm()
      mockFindOneWithDecryption
        .mockResolvedValueOnce(pendingRequest())
        .mockRejectedValueOnce(new EncryptionUnavailableError())
      mockSendEmail.mockRejectedValueOnce(new Error('smtp down'))

      const job = makeJob({
        kind: 'admin-notification',
        requestId: 'req-1',
        locale: 'en',
        requestedAt: REQUESTED_AT.toISOString(),
      })

      await expect(handle(job, makeCtx(rootEm))).rejects.toThrow('smtp down')
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'smtp down' }),
        expect.objectContaining({ module: 'onboarding', code: 'onboarding.admin_email_failed' }),
      )

      await expect(handle(job, makeCtx(rootEm))).rejects.toBeInstanceOf(EncryptionUnavailableError)
      expect(reportError).toHaveBeenCalledWith(
        expect.any(EncryptionUnavailableError),
        expect.objectContaining({ module: 'onboarding', code: 'onboarding.signup_email_encryption_unavailable' }),
      )
    })
  })
})

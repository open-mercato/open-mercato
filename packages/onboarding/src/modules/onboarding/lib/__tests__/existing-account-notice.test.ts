/** @jest-environment node */
const sendEmail = jest.fn()

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}))

import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import {
  EXISTING_ACCOUNT_NOTICE_WINDOW_MS,
  sendExistingAccountNotice,
} from '../existing-account-notice'

const VICTIM_EMAIL = 'victim@example.com'

const copy = {
  preview: 'preview',
  heading: 'heading',
  greeting: 'greeting',
  body: 'body',
  cta: 'cta',
  ignore: 'ignore',
  footer: 'footer',
}

type StoredNotice = {
  id: string
  emailHash: string
  lastNoticeSentAt: Date | null
}

function makePersistedNoticeStore() {
  const rows = new Map<string, StoredNotice>()
  let seq = 0

  const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.trim().toLowerCase()
    if (normalized.startsWith('insert into "onboarding_existing_account_notices"')) {
      const [emailHash, now, , , cutoff] = params as [string, Date, Date, Date, Date]
      const existing = rows.get(emailHash)
      if (!existing) {
        seq += 1
        const created: StoredNotice = { id: `notice-${seq}`, emailHash, lastNoticeSentAt: now }
        rows.set(emailHash, created)
        return [{ id: created.id, last_notice_sent_at: created.lastNoticeSentAt }]
      }
      if (existing.lastNoticeSentAt === null || existing.lastNoticeSentAt.getTime() <= cutoff.getTime()) {
        existing.lastNoticeSentAt = now
        return [{ id: existing.id, last_notice_sent_at: existing.lastNoticeSentAt }]
      }
      return []
    }

    if (normalized.startsWith('update "onboarding_existing_account_notices"')) {
      const [, emailHash, expectedSentAt] = params as [Date, string, Date]
      const existing = rows.get(emailHash)
      if (existing && existing.lastNoticeSentAt?.getTime() === expectedSentAt.getTime()) {
        existing.lastNoticeSentAt = null
      }
      return { rowCount: 1 }
    }

    throw new Error(`unexpected SQL: ${sql}`)
  })

  const em = { getConnection: () => ({ execute }) }
  return { em, execute, rows }
}

function makeContainer(em: unknown, extra: Record<string, unknown> = {}) {
  return {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name in extra) return extra[name]
      throw new Error(`[internal] ${name} is not registered`)
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  sendEmail.mockResolvedValue(undefined)
})

describe('sendExistingAccountNotice — persisted DB-backed window (#5692)', () => {
  it('suppresses duplicate notices for 10 minutes in Postgres even with no rateLimiterService and RATE_LIMIT_ENABLED=false', async () => {
    const previousRateLimitEnabled = process.env.RATE_LIMIT_ENABLED
    process.env.RATE_LIMIT_ENABLED = 'false'
    try {
      const store = makePersistedNoticeStore()
      const t0 = new Date('2026-12-14T10:00:00.000Z')
      const tWithin = new Date(t0.getTime() + EXISTING_ACCOUNT_NOTICE_WINDOW_MS - 1_000)
      const tAfter = new Date(t0.getTime() + EXISTING_ACCOUNT_NOTICE_WINDOW_MS)

      // Separate containers (simulating two replicas with no rateLimiterService registered).
      const replicaA = makeContainer(store.em)
      const replicaB = makeContainer(store.em)

      await expect(
        sendExistingAccountNotice({
          container: replicaA,
          email: VICTIM_EMAIL,
          loginUrl: 'https://app.example.com/login',
          subject: 'About your Open Mercato account',
          copy,
          now: t0,
        }),
      ).resolves.toBe('sent')

      await expect(
        sendExistingAccountNotice({
          container: replicaB,
          email: VICTIM_EMAIL,
          loginUrl: 'https://app.example.com/login',
          subject: 'About your Open Mercato account',
          copy,
          now: tWithin,
        }),
      ).resolves.toBe('throttled')

      // Case/whitespace variant hashes to the same row and is also throttled.
      await expect(
        sendExistingAccountNotice({
          container: replicaB,
          email: '  VICTIM@Example.COM ',
          loginUrl: 'https://app.example.com/login',
          subject: 'About your Open Mercato account',
          copy,
          now: tWithin,
        }),
      ).resolves.toBe('throttled')

      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(store.rows.has(hashForLookup(VICTIM_EMAIL))).toBe(true)

      // Once 10 minutes have elapsed, sending is allowed again.
      await expect(
        sendExistingAccountNotice({
          container: replicaB,
          email: VICTIM_EMAIL,
          loginUrl: 'https://app.example.com/login',
          subject: 'About your Open Mercato account',
          copy,
          now: tAfter,
        }),
      ).resolves.toBe('sent')

      expect(sendEmail).toHaveBeenCalledTimes(2)
    } finally {
      if (previousRateLimitEnabled === undefined) delete process.env.RATE_LIMIT_ENABLED
      else process.env.RATE_LIMIT_ENABLED = previousRateLimitEnabled
    }
  })

  it('releases the persisted window on sendEmail failure so a retry still mails the owner', async () => {
    const store = makePersistedNoticeStore()
    const container = makeContainer(store.em)
    const t0 = new Date('2026-12-14T10:00:00.000Z')
    const tRetry = new Date('2026-12-14T10:00:05.000Z')

    sendEmail.mockRejectedValueOnce(new Error('smtp down'))

    await expect(
      sendExistingAccountNotice({
        container,
        email: VICTIM_EMAIL,
        loginUrl: 'https://app.example.com/login',
        subject: 'About your Open Mercato account',
        copy,
        now: t0,
      }),
    ).rejects.toThrow('smtp down')

    // Window was released on failure.
    expect(store.rows.get(hashForLookup(VICTIM_EMAIL))?.lastNoticeSentAt).toBeNull()

    await expect(
      sendExistingAccountNotice({
        container,
        email: VICTIM_EMAIL,
        loginUrl: 'https://app.example.com/login',
        subject: 'About your Open Mercato account',
        copy,
        now: tRetry,
      }),
    ).resolves.toBe('sent')

    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  it('fails open on DB throttle store errors so enumeration parity (#5505) is never broken', async () => {
    const brokenEm = {
      getConnection: () => ({
        execute: jest.fn().mockRejectedValue(new Error('relation does not exist')),
      }),
    }
    const container = makeContainer(brokenEm)

    await expect(
      sendExistingAccountNotice({
        container,
        email: VICTIM_EMAIL,
        loginUrl: 'https://app.example.com/login',
        subject: 'About your Open Mercato account',
        copy,
      }),
    ).resolves.toBe('sent')

    // Also propagates sendEmail failure on broken-mail instances even when DB failed open.
    sendEmail.mockRejectedValueOnce(new Error('smtp down'))
    await expect(
      sendExistingAccountNotice({
        container,
        email: VICTIM_EMAIL,
        loginUrl: 'https://app.example.com/login',
        subject: 'About your Open Mercato account',
        copy,
      }),
    ).rejects.toThrow('smtp down')

    expect(sendEmail).toHaveBeenCalledTimes(2)
  })

  it('reports release-window failure via telemetry without masking the original email delivery error', async () => {
    const reportError = jest.fn()
    const telemetry = await import('@open-mercato/shared/lib/telemetry/runtime')
    const telemetrySpy = jest.spyOn(telemetry, 'getTelemetryRuntime').mockReturnValue({
      reportError,
    } as never)
    const execute = jest.fn()
      .mockResolvedValueOnce([{ id: 'notice-1', last_notice_sent_at: new Date('2026-12-14T10:00:00.000Z') }])
      .mockRejectedValueOnce(new Error('db release write failed'))
    const container = makeContainer({ getConnection: () => ({ execute }) })
    sendEmail.mockRejectedValueOnce(new Error('smtp down'))

    try {
      await expect(
        sendExistingAccountNotice({
          container,
          email: VICTIM_EMAIL,
          loginUrl: 'https://app.example.com/login',
          subject: 'About your Open Mercato account',
          copy,
          now: new Date('2026-12-14T10:00:00.000Z'),
        }),
      ).rejects.toThrow('smtp down')

      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'db release write failed' }),
        expect.objectContaining({
          module: 'onboarding',
          code: 'onboarding.existing_account_notice_release_failed',
        }),
      )
    } finally {
      telemetrySpy.mockRestore()
    }
  })

  it('fails open when no EntityManager is registered in the container', async () => {
    const emptyContainer = {
      resolve: () => {
        throw new Error('not registered')
      },
    }

    await expect(
      sendExistingAccountNotice({
        container: emptyContainer,
        email: VICTIM_EMAIL,
        loginUrl: 'https://app.example.com/login',
        subject: 'About your Open Mercato account',
        copy,
      }),
    ).resolves.toBe('sent')
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })
})

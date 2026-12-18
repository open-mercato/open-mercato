const sendEmail = jest.fn()

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}))

import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { sendExistingAccountNotice } from '../modules/onboarding/lib/existing-account-notice'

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

function makeNoticeDb() {
  const rows = new Map<string, { id: string; lastNoticeSentAt: Date | null }>()
  let seq = 0
  const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.trim().toLowerCase()
    if (normalized.startsWith('insert into "onboarding_existing_account_notices"')) {
      const [emailHash, now, , , cutoff] = params as [string, Date, Date, Date, Date]
      const existing = rows.get(emailHash)
      if (!existing) {
        seq += 1
        rows.set(emailHash, { id: `notice-${seq}`, lastNoticeSentAt: now })
        return [{ id: `notice-${seq}`, last_notice_sent_at: now }]
      }
      if (existing.lastNoticeSentAt === null || existing.lastNoticeSentAt.getTime() <= cutoff.getTime()) {
        existing.lastNoticeSentAt = now
        return [{ id: existing.id, last_notice_sent_at: now }]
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
  return { getConnection: () => ({ execute }) }
}

function containerFor(em: ReturnType<typeof makeNoticeDb> | null, limiter: RateLimiterService | null) {
  return {
    resolve: (name: string) => {
      if (name === 'em') {
        if (!em) throw new Error('[internal] em is not registered')
        return em
      }
      if (name === 'rateLimiterService') {
        if (!limiter) throw new Error('[internal] rateLimiterService is not registered')
        return limiter
      }
      throw new Error(`[internal] unexpected resolve(${name})`)
    },
  }
}

function notice(em: ReturnType<typeof makeNoticeDb> | null, limiter: RateLimiterService | null, email: string) {
  return sendExistingAccountNotice({
    container: containerFor(em, limiter),
    email,
    loginUrl: 'https://app.example.com/login',
    subject: 'About your Open Mercato account',
    copy,
  })
}

function limiterService(enabled: boolean): RateLimiterService {
  return new RateLimiterService({
    enabled,
    strategy: 'memory',
    keyPrefix: 'test',
    trustProxyDepth: 0,
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  sendEmail.mockResolvedValue(undefined)
})

describe('existing-account notice persisted window independence from RateLimiterService (#5692)', () => {
  it('sends once per address per window when rate limiting is enabled', async () => {
    const em = makeNoticeDb()
    const limiter = limiterService(true)

    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('sent')
    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('throttled')

    expect(sendEmail).toHaveBeenCalledTimes(1)
    await limiter.destroy()
  })

  it('throttles a case-variant address through the same persisted window', async () => {
    const em = makeNoticeDb()
    const limiter = limiterService(true)

    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('sent')
    await expect(notice(em, limiter, ' VICTIM@Example.COM ')).resolves.toBe('throttled')

    expect(hashForLookup(' VICTIM@Example.COM ')).toBe(hashForLookup(VICTIM_EMAIL))
    expect(sendEmail).toHaveBeenCalledTimes(1)
    await limiter.destroy()
  })

  it('releases the window on a failed send so the next attempt still mails the owner', async () => {
    const em = makeNoticeDb()
    const limiter = limiterService(true)
    sendEmail.mockRejectedValueOnce(new Error('smtp down'))

    await expect(notice(em, limiter, VICTIM_EMAIL)).rejects.toThrow('smtp down')
    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('sent')

    expect(sendEmail).toHaveBeenCalledTimes(2)
    await limiter.destroy()
  })

  it('does not share a window with the endpoint\'s own per-IP limiter', async () => {
    const em = makeNoticeDb()
    const limiter = limiterService(true)
    const endpointConfig: RateLimitConfig = {
      points: 10,
      duration: 60,
      blockDuration: 60,
      keyPrefix: 'onboarding',
    }

    await limiter.consume(hashForLookup(VICTIM_EMAIL), endpointConfig)
    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('sent')

    expect(sendEmail).toHaveBeenCalledTimes(1)
    await limiter.destroy()
  })

  it('still throttles when rate limiting is disabled', async () => {
    const em = makeNoticeDb()
    const limiter = limiterService(false)

    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('sent')
    await expect(notice(em, limiter, VICTIM_EMAIL)).resolves.toBe('throttled')

    expect(sendEmail).toHaveBeenCalledTimes(1)
    await limiter.destroy()
  })

  it('still throttles when no rate limiter is registered at all', async () => {
    const em = makeNoticeDb()

    await expect(notice(em, null, VICTIM_EMAIL)).resolves.toBe('sent')
    await expect(notice(em, null, VICTIM_EMAIL)).resolves.toBe('throttled')

    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('fails open and sends unthrottled when no DB EntityManager is available', async () => {
    await expect(notice(null, null, VICTIM_EMAIL)).resolves.toBe('sent')
    await expect(notice(null, null, VICTIM_EMAIL)).resolves.toBe('sent')

    expect(sendEmail).toHaveBeenCalledTimes(2)
  })
})

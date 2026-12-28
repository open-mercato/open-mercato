jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { writeFailedInboundDeadLetter, writeIngestDeadLetter } from '../dead-letter'
import { InboundSourcesChangedError } from '../inbound-sources-fence'

function makeEm() {
  const em: any = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  em.transactional = jest.fn(async (work: (transaction: unknown) => Promise<unknown>) => work(em))
  em.fork = jest.fn(() => em)
  return em
}

const base = {
  scope: { tenantId: '550e8400-e29b-41d4-a716-446655440020', organizationId: null },
  channel: { id: 'channel-1', providerKey: 'imap' },
  message: { externalMessageId: 'm-1', body: 'content of the message' } as never,
  err: new Error('malformed MIME body'),
  errorMessage: 'malformed MIME body',
}

describe('writeIngestDeadLetter', () => {
  it('writes without a transaction when no guard is given, as before', async () => {
    const em = makeEm()
    await writeIngestDeadLetter({ ...base, em })
    expect(em.transactional).not.toHaveBeenCalled()
    expect(em.persist).toHaveBeenCalledTimes(1)
  })

  it('runs the guard first inside its own transaction', async () => {
    const em = makeEm()
    const guard = jest.fn(async () => undefined)
    await writeIngestDeadLetter({ ...base, em, guard })
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(guard).toHaveBeenCalledWith(em)
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(em.persist.mock.invocationCallOrder[0])
  })

  it('rethrows a stale check and stores nothing', async () => {
    const em = makeEm()
    const guard = jest.fn(async () => {
      throw new InboundSourcesChangedError('changed')
    })
    await expect(writeIngestDeadLetter({ ...base, em, guard })).rejects.toMatchObject({ code: 'inbound_sources_changed' })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('rethrows a check that fails for another reason, so the caller keeps its cursor', async () => {
    const em = makeEm()
    const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
    await expect(
      writeIngestDeadLetter({
        ...base,
        em,
        guard: async () => {
          throw lockTimeout
        },
      }),
    ).rejects.toBe(lockTimeout)
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('runs the guarded write on a cleared fork', async () => {
    const em = makeEm()
    await writeIngestDeadLetter({ ...base, em, guard: async () => undefined })
    expect(em.fork).toHaveBeenCalledWith({ clear: true })
  })

  it('stays best-effort when the insert itself fails', async () => {
    const em = makeEm()
    em.flush.mockRejectedValueOnce(new Error('connection reset'))
    await expect(writeIngestDeadLetter({ ...base, em, guard: async () => undefined })).resolves.toBeUndefined()
  })
})

describe('writeFailedInboundDeadLetter', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
  })

  it('persists a dead-letter row for an adapter-level parse failure', async () => {
    const em = makeEm()
    await writeFailedInboundDeadLetter({
      em,
      scope: base.scope,
      channel: base.channel,
      failed: {
        externalMessageId: 'imap:10@alice@example.com',
        externalUid: '10',
        errorClass: 'MimeParseError',
        errorMessage: 'MIME parser exceeded the 200ms limit',
        rawBody: 'raw mime prefix',
      },
      guard: async () => undefined,
    })
    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        channelId: 'channel-1',
        providerKey: 'imap',
        externalUid: '10',
        externalMessageId: 'imap:10@alice@example.com',
        errorClass: 'MimeParseError',
        errorMessage: 'MIME parser exceeded the 200ms limit',
        rawBody: 'raw mime prefix',
      }),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
  })

  it('deduplicates when an identical (channelId, externalMessageId) dead-letter already exists', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({ id: 'existing-dl' })
    const em = makeEm()
    await writeFailedInboundDeadLetter({
      em,
      scope: base.scope,
      channel: base.channel,
      failed: {
        externalMessageId: 'imap:10@alice@example.com',
        externalUid: '10',
        errorClass: 'MimeParseError',
        errorMessage: 'MIME parser exceeded the 200ms limit',
      },
    })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('rethrows InboundSourcesChangedError without persisting message content', async () => {
    const em = makeEm()
    await expect(
      writeFailedInboundDeadLetter({
        em,
        scope: base.scope,
        channel: base.channel,
        failed: {
          externalMessageId: 'imap:10@alice@example.com',
          errorClass: 'MimeParseError',
          errorMessage: 'MIME parser exceeded the 200ms limit',
          rawBody: 'sensitive raw',
        },
        guard: async () => {
          throw new InboundSourcesChangedError('changed')
        },
      }),
    ).rejects.toMatchObject({ code: 'inbound_sources_changed' })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('does not double-truncate an already-truncated rawBody preview', async () => {
    process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES = '16'
    try {
      const em = makeEm()
      await writeFailedInboundDeadLetter({
        em,
        scope: base.scope,
        channel: base.channel,
        failed: {
          externalMessageId: 'imap:10@alice@example.com',
          errorClass: 'MimeParseError',
          errorMessage: 'limit exceeded',
          rawBody: `${'A'.repeat(16)}…[truncated]`,
        },
      })
      expect(em.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          rawBody: `${'A'.repeat(16)}…[truncated]`,
        }),
      )
    } finally {
      delete process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES
    }
  })

  it('strips NUL bytes from rawBody before persisting to PostgreSQL TEXT', async () => {
    const em = makeEm()
    await writeFailedInboundDeadLetter({
      em,
      scope: base.scope,
      channel: base.channel,
      failed: {
        externalMessageId: 'imap:11@alice@example.com',
        errorClass: 'MimeParseError',
        errorMessage: 'parse failed',
        rawBody: 'From:\u0000 attacker@example.com\u0000',
      },
    })
    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rawBody: 'From: attacker@example.com',
      }),
    )
  })
})

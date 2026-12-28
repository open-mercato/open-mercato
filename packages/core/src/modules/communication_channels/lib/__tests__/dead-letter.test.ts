jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
}))

import {
  buildFailedInboundMessage,
  truncateRawText,
  writeFailedInboundDeadLetter,
  writeIngestDeadLetter,
} from '../dead-letter'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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

describe('truncateRawText / buildFailedInboundMessage / writeFailedInboundDeadLetter', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
  })

  it('truncates multi-byte buffers by byte budget, strips NUL bytes, and stays idempotent', () => {
    const previous = process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES
    process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES = '16'
    try {
      const raw = Buffer.from('hello\u0000world-extra-bytes-here', 'utf-8')
      const once = truncateRawText(raw)
      expect(once).toBe('helloworld-extr…[truncated]')
      expect(once).not.toContain('\u0000')
      expect(truncateRawText(once)).toBe(once)
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES
      else process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES = previous
    }
  })

  it('builds a bounded FailedInboundMessage and persists it once under the fence guard', async () => {
    const em = makeEm()
    const guard = jest.fn(async () => undefined)
    const failed = buildFailedInboundMessage({
      externalMessageId: 'imap:10@alice@example.com',
      externalUid: '10',
      error: new RangeError('Failed to parse HTML'),
      reason: 'inbound_parse_failed',
      rawBody: Buffer.from('<div>'.repeat(100)),
      channelMetadata: { uid: 10 },
    })

    await writeFailedInboundDeadLetter({
      em,
      scope: base.scope,
      channel: base.channel,
      failed,
      guard,
    })

    expect(guard).toHaveBeenCalledTimes(1)
    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        channelId: 'channel-1',
        providerKey: 'imap',
        externalUid: '10',
        externalMessageId: 'imap:10@alice@example.com',
        errorClass: 'RangeError',
        errorMessage: 'Failed to parse HTML',
      }),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('deduplicates an existing dead-letter row by (channelId, externalMessageId)', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce({ id: 'existing-dl' })
    const em = makeEm()
    await writeFailedInboundDeadLetter({
      em,
      scope: base.scope,
      channel: base.channel,
      failed: buildFailedInboundMessage({
        externalMessageId: 'imap:10@alice@example.com',
        error: new Error('Failed to parse HTML'),
      }),
    })
    expect(em.persist).not.toHaveBeenCalled()
  })
})

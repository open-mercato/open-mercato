jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
}))

import { writeIngestDeadLetter } from '../dead-letter'
import { InboundSourcesChangedError } from '../inbound-sources-fence'

function makeEm() {
  const em: any = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  em.transactional = jest.fn(async (work: (transaction: unknown) => Promise<unknown>) => work(em))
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

  it('stays best-effort for other failures', async () => {
    const em = makeEm()
    em.flush.mockRejectedValueOnce(new Error('connection reset'))
    await expect(writeIngestDeadLetter({ ...base, em, guard: async () => undefined })).resolves.toBeUndefined()
  })
})

import type { EntityManager } from '@mikro-orm/postgresql'
import type { PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import { createElevenLabsConversationsPrivacyHandler, resolveSubjectIds } from '../lib/privacy'

type Row = Record<string, unknown>
let rows: Row[] = []
const mockFind = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '55555555-5555-4555-8555-555555555555'

type FakeEm = {
  fork: () => FakeEm
  flush: jest.Mock
  nativeDelete: jest.Mock
  transactional: jest.Mock
}

function makeEm(): FakeEm {
  const em: FakeEm = {
    fork: () => em,
    flush: jest.fn(async () => undefined),
    nativeDelete: jest.fn(async () => 1),
    transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(em)),
  }
  return em
}

function request(): PrivacyRequest {
  return {
    scope: { tenantId: TENANT, organizationId: ORG },
    subject: { kind: 'customers:person', id: PERSON_ID },
    lookup: [{ kind: 'person_id', value: PERSON_ID }, { kind: 'person_id', value: 'not-a-uuid' }],
  } as unknown as PrivacyRequest
}

beforeEach(() => {
  rows = [
    { id: 'a', bindingId: 'b', organizationId: ORG, channel: 'web', status: 'completed', subjectId: PERSON_ID, subjectEntityType: 'customers:person', context: { subject: { displayName: 'Ada' } }, lastError: null, requestedAt: new Date(0) },
    { id: 'c', bindingId: 'b', organizationId: ORG, channel: 'web', status: 'in_progress', subjectId: PERSON_ID, subjectEntityType: 'customers:person', context: { subject: { displayName: 'Ada' } }, lastError: null, requestedAt: new Date(0) },
  ]
  mockFind.mockReset()
  mockFind.mockImplementation(async (_em: unknown, _entity: unknown, where: Row) => {
    expect(where).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG, subjectId: { $in: [PERSON_ID] } }))
    return rows
  })
})

describe('elevenLabsConversationsPrivacyHandler', () => {
  it('resolves only valid person ids from lookup and subject', () => {
    expect(resolveSubjectIds(request())).toEqual([PERSON_ID])
  })

  it('counts and exports the subject conversations including context', async () => {
    const handler = createElevenLabsConversationsPrivacyHandler(makeEm() as unknown as EntityManager)
    expect(await handler.countSubject!(request())).toEqual({ sections: [{ key: 'elevenlabs_conversations', records: 2 }], files: 0 })
    const exported = await handler.exportSubject!(request())
    expect(exported.sections[0].records[0]).toEqual(expect.objectContaining({ id: 'a', context: { subject: { displayName: 'Ada' } } }))
  })

  it('anonymizes finished conversations and retains active ones', async () => {
    const em = makeEm()
    const handler = createElevenLabsConversationsPrivacyHandler(em as unknown as EntityManager)
    const result = await handler.eraseSubject!(request(), { dryRun: false } as never)
    expect(result.anonymized).toBe(1)
    expect(result.retained).toEqual([expect.objectContaining({ count: 1, reason: 'open_case' })])
    expect(rows[0]).toEqual(expect.objectContaining({ context: null, subjectId: null, subjectEntityType: null }))
    expect(rows[1].context).not.toBeNull()
    expect(em.flush).toHaveBeenCalled()
  })

  it('hard-deletes finished conversations in the subject scope', async () => {
    const em = makeEm()
    const handler = createElevenLabsConversationsPrivacyHandler(em as unknown as EntityManager)
    const result = await handler.eraseSubject!(request(), { dryRun: false, mode: 'hard_delete' } as never)
    expect(result.deleted).toBe(1)
    expect(em.nativeDelete).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG, id: { $in: ['a'] } })
  })

  it('changes nothing on a dry run and returns nothing without a subject id', async () => {
    const em = makeEm()
    const handler = createElevenLabsConversationsPrivacyHandler(em as unknown as EntityManager)
    await handler.eraseSubject!(request(), { dryRun: true } as never)
    expect(em.flush).not.toHaveBeenCalled()
    const empty = { scope: { tenantId: TENANT }, lookup: [] } as unknown as PrivacyRequest
    expect(await handler.countSubject!(empty)).toEqual({ sections: [], files: 0 })
  })
})

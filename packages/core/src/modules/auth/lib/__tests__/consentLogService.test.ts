import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { ConsentEvent, ConsentSubject, UserConsent } from '../../data/entities'
import { ConsentWithdrawalConflict, createConsentLogService } from '../consentLogService'
import { verifyConsentEventIntegrityHash, verifyConsentIntegrityHash } from '../consentIntegrity'

const mockEmitAuthEvent = jest.fn(async () => undefined)

jest.mock('../../events', () => ({
  emitAuthEvent: (...args: unknown[]) => mockEmitAuthEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: any, entity: unknown, where: Record<string, unknown>) =>
    em.findOne(entity, where),
  ),
}))

function createInMemoryEm() {
  const subjects: ConsentSubject[] = []
  const events: ConsentEvent[] = []
  const projections: UserConsent[] = []
  let seq = 1
  let pending: Array<{ entity: unknown; record: any }> = []
  let simulateEventUniqueCollisionOnce = false

  const match = (record: any, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => record[k] === v)

  const em: any = {
    fork: () => em,
    execute: jest.fn().mockResolvedValue([]),
    transactional: async (fn: (tx: any) => Promise<any>) => fn(em),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === ConsentSubject) return subjects.find((r) => match(r, where)) ?? null
      if (entity === ConsentEvent) return events.find((r) => match(r, where)) ?? null
      if (entity === UserConsent) return projections.find((r) => match(r, where)) ?? null
      return null
    }),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => ({
      id: `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`,
      ...data,
      __entity: entity,
    })),
    persist: jest.fn((record: any) => {
      pending.push({ entity: record.__entity, record })
    }),
    flush: jest.fn(async () => {
      const batch = [...pending]
      pending = []
      for (const item of batch) {
        if (item.entity === ConsentSubject) {
          if (!subjects.includes(item.record)) subjects.push(item.record)
        } else if (item.entity === ConsentEvent) {
          if (simulateEventUniqueCollisionOnce) {
            simulateEventUniqueCollisionOnce = false
            // Simulate concurrent winner inserting the event right before our flush
            if (!events.some((e) => e.subjectRef === item.record.subjectRef && e.idempotencyKey === item.record.idempotencyKey)) {
              events.push(item.record)
            }
            const err: any = new Error('duplicate key value violates unique constraint')
            err.code = '23505'
            throw err
          }
          const dup = events.find(
            (e) =>
              e.subjectRef === item.record.subjectRef &&
              e.tenantId === item.record.tenantId &&
              e.idempotencyKey === item.record.idempotencyKey,
          )
          if (dup) {
            const err: any = new Error('duplicate key value violates unique constraint')
            err.code = '23505'
            throw err
          }
          events.push(item.record)
        } else if (item.entity === UserConsent) {
          if (!projections.includes(item.record)) projections.push(item.record)
        }
      }
    }),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, patch: Record<string, unknown>) => {
      if (entity !== ConsentEvent) return 0
      let count = 0
      for (const row of events) {
        if (match(row, where)) {
          Object.assign(row, patch)
          count += 1
        }
      }
      return count
    }),
    nativeDelete: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      const list = entity === UserConsent ? projections : entity === ConsentSubject ? subjects : []
      let removed = 0
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (match(list[i], where)) {
          list.splice(i, 1)
          removed += 1
        }
      }
      return removed
    }),
  }

  return {
    em,
    subjects,
    events,
    projections,
    triggerConcurrentCollisionOnce: () => {
      simulateEventUniqueCollisionOnce = true
    },
  }
}

describe('ConsentLogService', () => {
  const userId = 'ab111111-1111-4111-8111-111111111111'
  const tenantId = '22222222-2222-4222-8222-222222222222'
  const orgId = '33333333-3333-4333-8333-333333333333'
  const docId = '44444444-4444-4444-8444-444444444444'

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.CONSENT_INTEGRITY_SECRET = 'service-test-secret'
  })

  it('records one withdrawal for the current scoped grant', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)
    const scope = { userId, tenantId, organizationId: orgId, consentType: 'marketing_email' }
    await service.record({ ...scope, action: 'granted', idempotencyKey: 'grant' })
    const grant = store.projections[0]
    const withdrawal = {
      ...scope,
      action: 'withdrawn' as const,
      expectedGrantUpdatedAt: grant.updatedAt ?? grant.createdAt,
      idempotencyKey: 'withdrawal',
    }

    await expect(service.record({ ...withdrawal, organizationId: docId })).rejects.toBeInstanceOf(ConsentWithdrawalConflict)
    await expect(service.record(withdrawal)).resolves.toMatchObject({ deduplicated: false })
    await expect(service.record(withdrawal)).resolves.toMatchObject({ deduplicated: true })
    await expect(service.record({ ...withdrawal, idempotencyKey: 'another-withdrawal' })).rejects.toBeInstanceOf(ConsentWithdrawalConflict)
    expect(store.events.map(({ action }) => action)).toEqual(['granted', 'withdrawn'])
    expect(grant.isGranted).toBe(false)
  })

  it('dual-writes ConsentSubject, ConsentEvent (cev1), and UserConsent (v2) with document snapshot', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)
    const occurredAt = new Date('2026-12-12T10:00:00.000Z')

    const result = await service.record({
      userId: userId.toUpperCase(),
      tenantId,
      organizationId: orgId,
      consentType: 'terms',
      action: 'granted',
      occurredAt,
      source: 'onboarding',
      ipAddress: '203.0.113.42',
      document: { id: docId, kind: 'terms', version: 2, contentHash: 'sha256:abcd' },
      idempotencyKey: 'onboarding:req-1:terms:granted',
    })

    expect(result.deduplicated).toBe(false)
    expect(store.subjects).toHaveLength(1)
    expect(store.events).toHaveLength(1)
    expect(store.projections).toHaveLength(1)

    const event = store.events[0]
    expect(event.subjectRef).toBe(result.subjectRef)
    expect(event.integrityHash.startsWith('cev1:')).toBe(true)
    expect(
      verifyConsentEventIntegrityHash(
        {
          subjectRef: event.subjectRef,
          tenantId: event.tenantId,
          consentType: event.consentType,
          action: event.action,
          occurredAt: event.occurredAt,
          source: event.source,
          documentId: event.documentId,
          documentKind: event.documentKind,
          documentVersion: event.documentVersion,
          documentContentHash: event.documentContentHash,
        },
        event.integrityHash,
      ),
    ).toBe(true)

    const proj = store.projections[0]
    expect(proj.userId).toBe(userId)
    expect(proj.integrityHash?.startsWith('v2:')).toBe(true)
    expect(proj.documentId).toBe(docId)
    expect(proj.documentVersion).toBe(2)
    expect(
      verifyConsentIntegrityHash(
        {
          userId: proj.userId,
          tenantId: proj.tenantId,
          consentType: proj.consentType,
          isGranted: proj.isGranted,
          grantedAt: proj.grantedAt,
          withdrawnAt: proj.withdrawnAt,
          ipAddress: proj.ipAddress,
          source: proj.source,
          documentId: proj.documentId,
          documentKind: proj.documentKind,
          documentVersion: proj.documentVersion,
          documentContentHash: proj.documentContentHash,
        },
        proj.integrityHash,
      ),
    ).toBe(true)
    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.consent.granted', expect.objectContaining({
      eventId: result.eventId,
      consentType: 'terms',
      documentVersion: 2,
    }))
  })

  it('reports publication failure without failing the durable consent write', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)
    const failure = new Error('test event publication outage')
    const reportError = jest.fn(() => { throw new Error('telemetry unavailable') })
    const unregister = registerTelemetryErrorReporter(reportError)
    mockEmitAuthEvent.mockRejectedValueOnce(failure)

    try {
      const result = await service.record({
        userId, tenantId, organizationId: orgId, consentType: 'terms', action: 'granted',
        idempotencyKey: 'event-publication-outage',
      })
      expect(result.eventId).toBeTruthy()
      expect(reportError).toHaveBeenCalledWith(failure, { code: 'auth.consent_log.lifecycle_event_failed' })
    } finally {
      unregister()
    }
  })

  it('deduplicates sequential and concurrent retries by idempotencyKey', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)

    const first = await service.record({
      userId,
      tenantId,
      consentType: 'marketing_email',
      action: 'granted',
      source: 'onboarding',
      idempotencyKey: 'onboarding:req-2:marketing_email:granted',
    })
    const second = await service.record({
      userId,
      tenantId,
      consentType: 'marketing_email',
      action: 'granted',
      source: 'onboarding',
      idempotencyKey: 'onboarding:req-2:marketing_email:granted',
    })

    expect(first.deduplicated).toBe(false)
    expect(second).toEqual({ eventId: first.eventId, subjectRef: first.subjectRef, deduplicated: true })
    expect(store.events).toHaveLength(1)
    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)

    // Concurrent unique violation race on a fresh key resolves to the committed winner
    store.triggerConcurrentCollisionOnce()
    const raced = await service.record({
      userId,
      tenantId,
      consentType: 'terms',
      action: 'granted',
      source: 'onboarding',
      idempotencyKey: 'onboarding:req-2:terms:granted',
    })
    expect(raced.deduplicated).toBe(true)
    expect(store.events).toHaveLength(2)
    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
  })

  it('rejects unknown consent types and free-text sources', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)

    await expect(
      service.record({
        userId,
        tenantId,
        consentType: 'unknown_type',
        action: 'granted',
        idempotencyKey: 'k1',
      }),
    ).rejects.toThrow(/Unknown consent type/i)

    await expect(
      service.record({
        userId,
        tenantId,
        consentType: 'terms',
        action: 'granted',
        source: 'free text with spaces',
        idempotencyKey: 'k2',
      }),
    ).rejects.toThrow(/Invalid consent source/i)
  })

  it('erases consent subject per Art. 17: destroys salt & projections, clears ip_address, preserves cev1 seal, prevents relinking', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)

    const recorded = await service.record({
      userId,
      tenantId,
      consentType: 'terms',
      action: 'granted',
      occurredAt: new Date('2026-12-12T11:00:00.000Z'),
      source: 'onboarding',
      ipAddress: '198.51.100.9',
      document: { id: docId, kind: 'terms', version: 1, contentHash: 'sha256:1234' },
      idempotencyKey: 'onboarding:req-3:terms:granted',
    })

    const originalHash = store.events[0].integrityHash
    const erased = await service.eraseConsentSubject({ userId, tenantId })
    expect(erased).toEqual({
      found: true,
      eventsAnonymized: 1,
      projectionsDeleted: 1,
      subjectDeleted: true,
    })

    // Salt and projection rows are hard-deleted
    expect(store.subjects).toHaveLength(0)
    expect(store.projections).toHaveLength(0)

    // Retained event has ip_address cleared, anonymized_at set, and ORIGINAL seal still verifies!
    expect(store.events).toHaveLength(1)
    const retained = store.events[0]
    expect(retained.ipAddress).toBeNull()
    expect(retained.anonymizedAt).toBeInstanceOf(Date)
    expect(retained.integrityHash).toBe(originalHash)
    expect(
      verifyConsentEventIntegrityHash(
        {
          subjectRef: retained.subjectRef,
          tenantId: retained.tenantId,
          consentType: retained.consentType,
          action: retained.action,
          occurredAt: retained.occurredAt,
          source: retained.source,
          documentId: retained.documentId,
          documentKind: retained.documentKind,
          documentVersion: retained.documentVersion,
          documentContentHash: retained.documentContentHash,
        },
        retained.integrityHash,
      ),
    ).toBe(true)

    // Re-querying resolves nothing; re-recording for the same userId mints a brand-new salt & different subjectRef
    expect(await service.resolveSubjectRef({ userId, tenantId })).toBeNull()
    const reRecorded = await service.record({
      userId,
      tenantId,
      consentType: 'terms',
      action: 'granted',
      source: 'onboarding',
      idempotencyKey: 'onboarding:req-4:terms:granted',
    })
    expect(reRecorded.subjectRef).not.toBe(recorded.subjectRef)
  })

  it('runs eraseConsentSubject inside a caller-provided transaction and normalizes userId case', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)

    await service.record({
      userId: userId.toUpperCase(),
      tenantId,
      consentType: 'terms',
      action: 'granted',
      source: 'onboarding',
      ipAddress: '198.51.100.12',
      idempotencyKey: 'onboarding:tx-1:terms:granted',
    })

    const forkSpy = jest.spyOn(store.em, 'fork')
    const txSpy = jest.spyOn(store.em, 'transactional')

    const erased = await service.eraseConsentSubject({
      userId: userId.toUpperCase(),
      tenantId,
      tx: store.em,
    })

    expect(erased).toEqual({
      found: true,
      eventsAnonymized: 1,
      projectionsDeleted: 1,
      subjectDeleted: true,
    })
    expect(forkSpy).not.toHaveBeenCalled()
    expect(txSpy).not.toHaveBeenCalled()
    expect(store.subjects).toHaveLength(0)
    expect(store.projections).toHaveLength(0)
    expect(store.events[0].ipAddress).toBeNull()
    expect(store.events[0].anonymizedAt).toBeInstanceOf(Date)
  })

  it('rejects a stale withdrawal idempotencyKey when the subject has re-granted consent', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)
    const { ConsentWithdrawalConflict } = require('../consentLogService')

    await service.record({
      userId,
      tenantId,
      organizationId: orgId,
      consentType: 'marketing_email',
      action: 'granted',
      source: 'onboarding',
      idempotencyKey: 'grant-1',
    })
    const grant1UpdatedAt = store.projections[0].updatedAt ?? store.projections[0].createdAt
    const withdrawalKey = `withdrawal:${store.projections[0].id}:${grant1UpdatedAt.toISOString()}`

    await service.record({
      userId,
      tenantId,
      organizationId: orgId,
      consentType: 'marketing_email',
      action: 'withdrawn',
      source: 'profile',
      idempotencyKey: withdrawalKey,
      expectedGrantUpdatedAt: grant1UpdatedAt,
    })

    // Subject re-grants marketing consent
    await service.record({
      userId,
      tenantId,
      organizationId: orgId,
      consentType: 'marketing_email',
      action: 'granted',
      source: 'profile',
      idempotencyKey: 'grant-2',
    })
    expect(store.projections[0].isGranted).toBe(true)

    // Replayed stale withdrawal with old idempotencyKey must throw ConsentWithdrawalConflict instead of returning deduplicated success
    await expect(service.record({
      userId,
      tenantId,
      organizationId: orgId,
      consentType: 'marketing_email',
      action: 'withdrawn',
      source: 'profile',
      idempotencyKey: withdrawalKey,
      expectedGrantUpdatedAt: grant1UpdatedAt,
    })).rejects.toBeInstanceOf(ConsentWithdrawalConflict)
  })

  it('decrypts tenant-scoped ConsentSubject with organizationId: null even when recording under a specific organization', async () => {
    const store = createInMemoryEm()
    const service = createConsentLogService(store.em)
    jest.mocked(findOneWithDecryption).mockClear()

    await service.record({
      userId,
      tenantId,
      organizationId: orgId,
      consentType: 'marketing_email',
      action: 'granted',
      source: 'onboarding',
      idempotencyKey: 'org-subject-decrypt-scope',
    })

    const subjectLookup = jest.mocked(findOneWithDecryption).mock.calls.find(
      ([, entity]) => entity === ConsentSubject,
    )
    expect(subjectLookup).toBeDefined()
    expect(subjectLookup?.[4]).toEqual({ tenantId, organizationId: null })
  })
})

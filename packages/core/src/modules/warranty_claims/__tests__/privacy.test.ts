import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import snapshot from '../migrations/.snapshot-open-mercato.json'
import privacy from '../privacy'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimRegistration,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'
import { createWarrantyClaimsPrivacyHandler } from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, opts?: unknown) =>
    em.find(entity, where, opts),
  ),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'

describe('warranty_claims privacy declaration', () => {
  it('validates and covers every snapshot table with zero extras', () => {
    const validated = validatePrivacyDeclaration('warranty_claims', privacy)
    const snapshotTables = snapshot.tables.map((t) => t.name).sort()
    const declared = [
      ...validated.dataClasses.flatMap((dc) => dc.tables),
      ...Object.keys(validated.exemptTables ?? {}),
    ].sort()
    expect(declared).toEqual(snapshotTables)
  })
})

describe('createWarrantyClaimsPrivacyHandler', () => {
  it('blocks open claims with open_case and mutates nothing', async () => {
    const openClaim = {
      id: 'claim-open',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'in_review',
      customerId: PERSON_ID,
      contactEmail: 'jan@example.com',
    }
    const flush = jest.fn()
    const nativeDelete = jest.fn()
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown) => (entity === WarrantyClaim ? [openClaim] : [])),
      nativeDelete,
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }

    const handler = createWarrantyClaimsPrivacyHandler({ em: em as never })
    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(res.blockers).toEqual([
      expect.objectContaining({
        table: 'warranty_claims',
        count: 1,
        reason: 'open_case',
        canFallbackAnonymize: false,
        retainedUntil: null,
      }),
    ])
    expect(flush).not.toHaveBeenCalled()
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it.each([true, false])('fails closed on unreadable lookup ciphertext (dryRun=%s)', async (dryRun) => {
    const nativeDelete = jest.fn()
    const em = {
      find: jest.fn(async () => [{
        id: 'opaque-claim',
        contactEmail: 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1',
      }]),
      nativeDelete,
    }
    const handler = createWarrantyClaimsPrivacyHandler({ em: em as never })
    await expect(handler.eraseSubject!({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      lookup: { emails: ['jan@example.com'] },
    }, { dryRun, mode: 'hard_delete' })).rejects.toThrow('privacy scan did not complete')
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it.each([true, false])('fails closed once the erasure scan budget is exhausted (dryRun=%s)', async (dryRun) => {
    const em = { find: jest.fn(async () => []) }
    const handler = createWarrantyClaimsPrivacyHandler({ em: em as never })
    const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(31_000)
    try {
      await expect(handler.eraseSubject!({
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        lookup: { emails: ['jan@example.com'] },
      }, { dryRun, mode: 'hard_delete' })).rejects.toThrow('privacy scan did not complete')
      expect(em.find).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('reports an exhausted discovery budget', async () => {
    const em = { find: jest.fn(async () => []) }
    const handler = createWarrantyClaimsPrivacyHandler({ em: em as never })
    const markScanIncomplete = jest.fn()
    await expect(handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { emails: ['jan@example.com'] },
      { deadlineMs: Date.now() - 1, markScanIncomplete },
    )).resolves.toEqual([])
    expect(markScanIncomplete).toHaveBeenCalledTimes(1)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('anonymizes closed claims, lines, events, deletes registrations, and collects filesToDelete', async () => {
    const closedClaim: Record<string, unknown> = {
      id: 'claim-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      claimNumber: 'WTY-001',
      claimType: 'warranty',
      status: 'closed',
      channel: 'portal',
      customerId: PERSON_ID,
      customerName: 'Jan Kowalski',
      contactEmail: 'jan@example.com',
      notes: 'Broken hinge',
      resolutionSummary: 'Replaced unit',
      returnLabelUrl: 'https://labels.test/1',
      returnTrackingNumber: 'TRK-1',
      externalRef: 'ext-1',
      intakeMessageRef: 'msg-1',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-02T00:00:00Z'),
    }
    const line: Record<string, unknown> = {
      id: 'line-1',
      claim: { id: 'claim-1' },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      lineNo: 1,
      faultDescription: 'Cracked screen',
      inspectionNotes: 'Verified damage',
      assessmentPayload: { reviewerNote: 'Jan dropped it' },
      lineStatus: 'approved',
      createdAt: new Date(),
    }
    const event: Record<string, unknown> = {
      id: 'evt-1',
      claim: { id: 'claim-1' },
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'comment',
      visibility: 'public',
      body: 'Hello Jan',
      payload: { email: 'jan@example.com' },
      actorCustomerId: PERSON_ID,
      createdAt: new Date(),
    }
    const reg: Record<string, unknown> = {
      id: 'reg-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      customerId: PERSON_ID,
      proofAttachmentId: 'att-proof-1',
      notes: 'Receipt from store',
      createdAt: new Date(),
    }

    const rlOp = {
      id: 'rl-op-1',
      claimId: 'claim-1',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      labelUrl: 'https://labels.example.test/p.pdf',
      trackingNumber: 'TRK-P',
      carrier: 'UPS',
      externalLabelId: 'ext-p',
      idempotencyKey: 'pii-email@example.com',
    }
    const flush = jest.fn(async () => {})
    const nativeDelete = jest.fn(async () => 1)
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === WarrantyClaim) return [closedClaim]
        if (entity === WarrantyClaimLine) return [line]
        if (entity === WarrantyClaimEvent) return [event]
        if (entity === WarrantyClaimRegistration) return [reg]
        if (entity === WarrantyClaimReturnLabelOperation) return [rlOp]
        return []
      }),
      count: jest.fn(async () => 1),
      nativeDelete,
      flush,
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }
    const attachmentService = {
      listByRecordRefs: jest.fn(async () => [
        { attachmentId: 'att-proof-1', fileName: 'registration-proof-reg-1.pdf', fileSize: 256 },
        { attachmentId: 'att-claim-photo', fileName: 'photo.jpg', fileSize: 512 },
      ]),
    }

    const handler = createWarrantyClaimsPrivacyHandler({ em: em as never, attachmentService })

    const exported = await handler.exportSubject({
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    })
    expect(exported.sections.map((s) => s.key)).toEqual([
      'warranty_claims',
      'warranty_claim_lines',
      'warranty_claim_events',
      'warranty_claim_registrations',
    ])
    expect(exported.files?.map((f) => f.attachmentId)).toEqual(['att-proof-1', 'att-claim-photo'])

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(res.blockers).toEqual([])
    expect(res.deleted).toBe(1) // registration
    expect(res.anonymized).toBe(3) // claim + line + event
    expect(res.filesToDelete).toEqual(['att-proof-1', 'att-claim-photo'])
    const decryptScope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    for (const entity of [WarrantyClaim, WarrantyClaimLine, WarrantyClaimEvent]) {
      expect(findWithDecryption).toHaveBeenCalledWith(
        em,
        entity,
        expect.objectContaining(decryptScope),
        undefined,
        decryptScope,
      )
    }
    expect(closedClaim.customerId).toBeNull()
    expect(closedClaim.customerName).toBeNull()
    expect(closedClaim.contactEmail).toBeNull()
    expect(closedClaim.notes).toBeNull()
    expect(closedClaim.resolutionSummary).toBeNull()
    expect(closedClaim.returnLabelUrl).toBeNull()
    expect(closedClaim.returnTrackingNumber).toBeNull()
    expect(line.faultDescription).toBeNull()
    expect(line.inspectionNotes).toBeNull()
    expect(line.assessmentPayload).toBeNull()
    expect(event.body).toBeNull()
    expect(event.payload).toBeNull()
    expect(event.actorCustomerId).toBeNull()
    expect(nativeDelete).toHaveBeenCalledWith(WarrantyClaimRegistration, expect.any(Object))
    expect(rlOp.labelUrl).toBeNull()
    expect(rlOp.trackingNumber).toBeNull()
    expect(rlOp.carrier).toBeNull()
    expect(rlOp.externalLabelId).toBeNull()
    expect(rlOp.idempotencyKey).toBe('redacted:rl-op-1')
    expect(res.tableBreakdown).toEqual(expect.arrayContaining([
      { table: 'warranty_claim_return_label_operations', action: 'anonymize', count: 1 },
    ]))
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('omits unowned registration proofAttachmentId from count, export, and filesToDelete', async () => {
    const reg: Record<string, unknown> = {
      id: 'reg-poisoned',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      customerId: PERSON_ID,
      proofAttachmentId: 'att-foreign-victim',
      notes: 'Poisoned registration',
      createdAt: new Date(),
    }
    const em: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown) => (entity === WarrantyClaimRegistration ? [reg] : [])),
      count: jest.fn(async () => 0),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => {}),
      fork() {
        return em
      },
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
    }
    const attachmentService = {
      listByRecordRefs: jest.fn(async () => []),
    }
    const handler = createWarrantyClaimsPrivacyHandler({ em: em as never, attachmentService })
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person' as const, id: PERSON_ID },
      lookup: {},
    }

    expect((await handler.countSubject!(request)).files).toBe(0)
    expect((await handler.exportSubject(request)).files).toBeUndefined()
    const erased = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(erased.filesToDelete).toEqual([])
  })
})

import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  InboxDiscrepancy,
  InboxEmail,
  InboxEmailAttachment,
  InboxProposal,
  InboxProposalAction,
} from '../data/entities'
import { createInboxOpsPrivacyHandler } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const EMAIL_ID = '44444444-4444-4444-8444-444444444444'
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555'
const ACTION_ID = '66666666-6666-4666-8666-666666666666'
const DISCREPANCY_ID = '77777777-7777-4777-8777-777777777777'
const ATT_ID = '88888888-8888-4888-8888-888888888888'

describe('inbox_ops privacy', () => {
  it('reports an expired subject-resolution scan', async () => {
    const em = { find: jest.fn(async () => []) }
    const handler = createInboxOpsPrivacyHandler(em as never)
    const markScanIncomplete = jest.fn()
    await expect(handler.findSubjects!(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      { emails: ['jan@example.com'] },
      { deadlineMs: 0, markScanIncomplete },
    )).resolves.toEqual([])
    expect(markScanIncomplete).toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  it.each([true, false])('fails closed on unreadable lookup ciphertext when dryRun is %s', async (dryRun) => {
    const em = {
      find: jest.fn(async (entity: unknown) => entity === InboxProposal
        ? [{ id: 'opaque-row', participants: 'AAAAAAAAAAAAAAAA:AAAA:AAAAAAAAAAAAAAAAAAAAAA==:v1' }]
        : []),
      transactional: async (run: (tx: unknown) => Promise<unknown>) => run(em),
      nativeDelete: jest.fn(),
      flush: jest.fn(),
    }
    const handler = createInboxOpsPrivacyHandler(em as never)
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }

    await expect(handler.eraseSubject!(request, { dryRun, mode: 'hard_delete' }))
      .rejects.toThrow('Inbox ops privacy scan did not complete')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('counts hard deletions without writing during preview, then removes scoped children before their parents', async () => {
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const email = { ...scope, id: EMAIL_ID, forwardedByAddress: 'jan@example.com' }
    const proposal = { ...scope, id: PROPOSAL_ID, inboxEmailId: EMAIL_ID, participants: [
      { email: 'jan@example.com', matchedContactId: PERSON_ID, matchedContactType: 'person' },
      { email: 'company@example.com', matchedContactId: ATT_ID, matchedContactType: 'company' },
    ] }
    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === InboxEmail) return [email]
        if (entity === InboxProposal) return [proposal]
        if (entity === InboxProposalAction) return [{ ...scope, id: ACTION_ID, proposalId: PROPOSAL_ID,
          matchedEntityType: 'product', matchedEntityId: ACTION_ID, createdEntityType: 'sales_order', createdEntityId: EMAIL_ID }]
        if (entity === InboxDiscrepancy) return [{ ...scope, id: DISCREPANCY_ID, proposalId: PROPOSAL_ID }]
        return []
      }),
      nativeUpdate: jest.fn(),
      nativeDelete: jest.fn(),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(em)),
    }
    const handler = createInboxOpsPrivacyHandler(em as never)
    const request = { scope, lookup: { emails: ['jan@example.com'] } }
    await expect(handler.findSubjects!(scope, request.lookup)).resolves.toEqual([{ kind: 'customers:person', id: PERSON_ID }])
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(preview).toMatchObject({ deleted: 4, anonymized: 0 })
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(result.deletedRefs).toEqual(preview.deletedRefs)
    expect(em.nativeDelete.mock.calls).toEqual([
      [InboxDiscrepancy, { ...scope, id: { $in: [DISCREPANCY_ID] } }],
      [InboxProposalAction, { ...scope, id: { $in: [ACTION_ID] } }],
      [InboxProposal, { ...scope, id: { $in: [PROPOSAL_ID] } }],
      [InboxEmailAttachment, { ...scope, inboxEmailId: { $in: [EMAIL_ID] } }],
      [InboxEmail, { ...scope, id: { $in: [EMAIL_ID] } }],
    ])
  })

  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('inbox_ops', privacy)
    expect(validated.dataClasses[0]?.id).toBe('inbox_ops.emails')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['person_id', 'email'])
  })

  it('scrubs email content while keeping dedup ids, scrubs proposals/actions/discrepancies, and calls messagesPrivacyService.clearBySource', async () => {
    const email = Object.assign(new InboxEmail(), {
      id: EMAIL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      messageId: '<msg-123@example.com>',
      contentHash: 'sha256-deadbeef',
      forwardedByAddress: 'jan@example.com',
      forwardedByName: 'Jan Kowalski',
      toAddress: 'ops@acme.com',
      subject: 'Order #42',
      rawText: 'Raw email body',
      rawHtml: '<p>Raw</p>',
      cleanedText: 'Cleaned body',
      threadMessages: [{ from: { email: 'jan@example.com' }, to: [], date: '2025-01-01', body: 'hi', contentType: 'text', isForwarded: false }],
      attachmentIds: [ATT_ID],
      receivedAt: new Date('2025-01-01T00:00:00.000Z'),
    })
    const proposal = Object.assign(new InboxProposal(), {
      id: PROPOSAL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      inboxEmailId: EMAIL_ID,
      summary: 'Jan requested order update',
      participants: [{ name: 'Jan Kowalski', email: 'jan@example.com', role: 'buyer', matchedContactId: PERSON_ID, matchedContactType: 'person' }],
      confidence: '0.95',
    })
    const action = Object.assign(new InboxProposalAction(), {
      id: ACTION_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      proposalId: PROPOSAL_ID,
      sortOrder: 1,
      actionType: 'update_order',
      description: 'Update order for Jan',
      payload: { email: 'jan@example.com' },
      confidence: '0.90',
      matchedEntityId: PERSON_ID,
    })
    const discrepancy = Object.assign(new InboxDiscrepancy(), {
      id: DISCREPANCY_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      proposalId: PROPOSAL_ID,
      type: 'unknown_contact',
      severity: 'warning',
      description: 'Mismatch for jan@example.com',
      expectedValue: 'jan@example.com',
      foundValue: 'other@example.com',
    })

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === InboxEmail) return where.id && typeof where.id === 'object' && '$gt' in (where.id as object) ? [] : [email]
        if (entity === InboxProposal) return where.id && typeof where.id === 'object' && '$gt' in (where.id as object) ? [] : [proposal]
        if (entity === InboxProposalAction) return [action]
        if (entity === InboxDiscrepancy) return [discrepancy]
        return []
      }),
      flush: jest.fn(async () => undefined),
      nativeUpdate: jest.fn(async () => 0),
    }

    const clearBySource = jest.fn(async () => [
      { entityType: 'messages:message', recordId: '99999999-9999-4999-8999-999999999999', organizationId: ORG_ID },
    ])
    const handler = createInboxOpsPrivacyHandler(em as never, { clearBySource })
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { emails: ['jan@example.com'] },
    }

    const exported = await handler.exportSubject(request)
    expect(exported.sections.map((s) => s.key)).toEqual([
      'inbox_emails',
      'inbox_proposals',
      'inbox_proposal_actions',
      'inbox_discrepancies',
    ])
    expect(exported.files).toHaveLength(1)

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(result.anonymized).toBe(4)
    expect(result.filesToDelete).toEqual([ATT_ID])
    expect(email.messageId).toBe('<msg-123@example.com>')
    expect(email.contentHash).toBe('sha256-deadbeef')
    expect(email.rawText).toBeNull()
    expect(email.rawHtml).toBeNull()
    expect(email.cleanedText).toBeNull()
    expect(email.threadMessages).toBeNull()
    expect(email.forwardedByAddress).toBe('')
    expect(proposal.participants).toEqual([])
    expect(proposal.summary).toBe('')
    expect(action.payload).toEqual({})
    expect(action.matchedEntityId).toBeNull()
    expect(discrepancy.description).toBe('')
    expect(clearBySource).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      'inbox_ops:inbox_email',
      [EMAIL_ID],
    )
    expect(result.touched.some((t) => t.entityType === 'messages:message')).toBe(true)
  })

  it('exports and erases only files inbox_ops still owns: no released ledger part and no soft-deleted email ids', async () => {
    const RELEASED_ATT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const DELETED_EMAIL_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const DELETED_ATT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const liveEmail = Object.assign(new InboxEmail(), {
      id: EMAIL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      forwardedByAddress: 'jan@example.com',
      toAddress: 'ops@acme.com',
      subject: 'Invoice',
      attachmentIds: [],
      receivedAt: new Date('2025-01-01T00:00:00.000Z'),
    })
    const deletedEmail = Object.assign(new InboxEmail(), {
      id: DELETED_EMAIL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      forwardedByAddress: 'jan@example.com',
      toAddress: 'ops@acme.com',
      subject: 'Old',
      attachmentIds: [DELETED_ATT_ID],
      deletedAt: new Date('2025-02-01T00:00:00.000Z'),
      receivedAt: new Date('2025-01-02T00:00:00.000Z'),
    })
    const releasedPart = Object.assign(new InboxEmailAttachment(), {
      id: 'part-released',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      inboxEmailId: EMAIL_ID,
      partKey: 'resend:1',
      disposition: 'attachment',
      status: 'released',
      attachmentId: RELEASED_ATT_ID,
    })
    const isScanPage = (where: Record<string, unknown>) => Boolean(where.id && typeof where.id === 'object' && '$gt' in (where.id as object))
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === InboxEmail) return isScanPage(where) ? [] : [liveEmail, deletedEmail]
        if (entity === InboxEmailAttachment) return [releasedPart]
        return []
      }),
      flush: jest.fn(async () => undefined),
      nativeUpdate: jest.fn(async () => 0),
    }
    const handler = createInboxOpsPrivacyHandler(em as never)
    const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }

    expect((await handler.countSubject!(request)).files).toBe(0)
    expect((await handler.exportSubject(request)).files).toBeUndefined()
    const dryRun = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(dryRun.filesToDelete).toEqual([])
  })

  it('exports the attachment ledger, fences a running ingest and releases every ledger part of erased emails', async () => {
    const STORED_ATT_ID = '99999999-9999-4999-8999-999999999990'
    const PART_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const email = Object.assign(new InboxEmail(), {
      id: EMAIL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      forwardedByAddress: 'jan@example.com',
      toAddress: 'ops@acme.com',
      subject: 'Invoice',
      attachmentIds: [ATT_ID],
      attachmentsStatus: 'processing',
      attachmentsClaimToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      receivedAt: new Date('2025-01-01T00:00:00.000Z'),
    })
    const part = Object.assign(new InboxEmailAttachment(), {
      id: PART_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      inboxEmailId: EMAIL_ID,
      partKey: 'resend:1',
      fileName: 'jan-kowalski-invoice.pdf',
      declaredMimeType: 'application/pdf',
      sizeBytes: 1024,
      contentId: 'cid-1',
      disposition: 'attachment',
      status: 'stored',
      attachmentId: STORED_ATT_ID,
      extractedText: 'Invoice for Jan Kowalski',
      createdAt: new Date('2025-01-01T00:00:01.000Z'),
    })
    const action = Object.assign(new InboxProposalAction(), {
      id: ACTION_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      proposalId: PROPOSAL_ID,
      sortOrder: 1,
      actionType: 'create_order',
      description: 'Order',
      payload: {},
      confidence: '0.90',
      sourceRefs: [{ kind: 'attachment', attachmentId: STORED_ATT_ID, fileName: 'jan-kowalski-invoice.pdf', snippet: 'Jan Kowalski' }],
    })
    const proposal = Object.assign(new InboxProposal(), {
      id: PROPOSAL_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      inboxEmailId: EMAIL_ID,
      summary: 'Order',
      participants: [],
      confidence: '0.95',
    })
    const isScanPage = (where: Record<string, unknown>) => Boolean(where.id && typeof where.id === 'object' && '$gt' in (where.id as object))
    const LATE_ATT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    let flushed = false
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === InboxEmail) return isScanPage(where) ? [] : [email]
        if (entity === InboxProposal) return isScanPage(where) ? [] : [proposal]
        if (entity === InboxEmailAttachment) {
          return flushed
            ? [{ id: PART_ID, attachmentId: STORED_ATT_ID }, { id: 'late-part', attachmentId: LATE_ATT_ID }]
            : [part]
        }
        if (entity === InboxProposalAction) return [action]
        return []
      }),
      flush: jest.fn(async () => { flushed = true }),
      nativeUpdate: jest.fn(async () => 2),
    }
    const handler = createInboxOpsPrivacyHandler(em as never)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      lookup: { emails: ['jan@example.com'] },
    }

    const counted = await handler.countSubject!(request)
    expect(counted.sections).toContainEqual({ key: 'inbox_email_attachments', records: 1 })
    expect(counted.files).toBe(2)

    const exported = await handler.exportSubject(request)
    const ledgerSection = exported.sections.find((section) => section.key === 'inbox_email_attachments')
    expect(ledgerSection?.records).toEqual([expect.objectContaining({
      id: PART_ID,
      inboxEmailId: EMAIL_ID,
      fileName: 'jan-kowalski-invoice.pdf',
      mimeType: 'application/pdf',
      status: 'stored',
      attachmentId: STORED_ATT_ID,
    })])
    expect(ledgerSection?.records[0]).not.toHaveProperty('extractedText')
    expect(exported.files?.map((file) => file.attachmentId)).toEqual([ATT_ID, STORED_ATT_ID])

    const exportedAction = exported.sections.find((section) => section.key === 'inbox_proposal_actions')?.records[0]
    expect(exportedAction).toMatchObject({ sourceRefs: action.sourceRefs })

    const dryRun = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(dryRun.filesToDelete).toEqual([ATT_ID, STORED_ATT_ID])
    expect(em.nativeUpdate).not.toHaveBeenCalled()

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(result.filesToDelete).toEqual([ATT_ID, STORED_ATT_ID, LATE_ATT_ID])
    expect(result.anonymizedRefs).toContainEqual({ entityType: 'inbox_ops:inbox_email_attachment', recordId: PART_ID, organizationId: ORG_ID })
    expect(result.tableBreakdown).toContainEqual({ table: 'inbox_email_attachments', action: 'anonymize', count: 1 })
    expect(email.attachmentIds).toBeNull()
    const [fenceEntity, fenceWhere, fenceValues] = em.nativeUpdate.mock.calls[0] as unknown as [unknown, unknown, Record<string, unknown>]
    expect(fenceEntity).toBe(InboxEmail)
    expect(fenceWhere).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, id: { $in: [EMAIL_ID] } })
    expect(fenceValues).toMatchObject({ attachmentsClaimToken: null, attachmentIds: null })
    expect((fenceValues.status as { sql: string }).sql).toBe(`case when "status" = 'received' and "attachments_status" in ('pending', 'processing') then 'failed' else "status" end`)
    expect((fenceValues.attachmentsStatus as { sql: string }).sql).toBe(`case when "attachments_status" is null then null else 'completed' end`)
    expect(em.nativeUpdate.mock.invocationCallOrder[0]).toBeLessThan(em.flush.mock.invocationCallOrder[0])
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      InboxEmailAttachment,
      { tenantId: TENANT_ID, organizationId: ORG_ID, inboxEmailId: { $in: [EMAIL_ID] } },
      expect.objectContaining({ status: 'released', fileName: null, contentId: null, extractedText: null, inFlightAt: null }),
    )
    expect(action.sourceRefs).toBeNull()
  })
})

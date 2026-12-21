import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  InboxDiscrepancy,
  InboxEmail,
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
})

import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  StaffLeaveRequest,
  StaffSupportTicket,
  StaffTeamMember,
  StaffTeamMemberAddress,
  StaffTimeEntry,
  StaffTimeTaskComment,
  StaffTimesheetPreference,
} from '../data/entities'
import { createStaffPrivacyHandler } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const MEMBER_ID = '44444444-4444-4444-8444-444444444444'
const PORTAL_USER_ID = '55555555-5555-4555-8555-555555555555'

describe('staff privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('staff', privacy)
    expect(validated.dataClasses[0]?.id).toBe('staff.team_members')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual([
      'team_member_id',
      'user_id',
      'person_id',
      'portal_user_id',
      'email',
    ])
  })

  it('blocks strict hard_delete with canFallbackAnonymize: true, and deletes non-HR rows while retaining HR records on anonymize', async () => {
    const member = Object.assign(new StaffTeamMember(), {
      id: MEMBER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      displayName: 'Anna Nowak',
      userId: USER_ID,
    })
    const address = Object.assign(new StaffTeamMemberAddress(), {
      id: '66666666-6666-4666-8666-666666666661',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      addressLine1: '123 Main St',
    })
    const pref = Object.assign(new StaffTimesheetPreference(), {
      id: '66666666-6666-4666-8666-666666666662',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      staffMemberId: MEMBER_ID,
    })
    const leave = Object.assign(new StaffLeaveRequest(), {
      id: '66666666-6666-4666-8666-666666666663',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      status: 'approved',
      note: 'Medical recovery',
      decisionComment: 'Approved by HR',
      startDate: new Date(),
      endDate: new Date(),
      timezone: 'UTC',
    })
    const entry = Object.assign(new StaffTimeEntry(), {
      id: '66666666-6666-4666-8666-666666666664',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      staffMemberId: MEMBER_ID,
      date: new Date(),
      durationMinutes: 480,
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === StaffTeamMember) return [member]
        if (entity === StaffTeamMemberAddress) return [address]
        if (entity === StaffTimesheetPreference) return [pref]
        if (entity === StaffLeaveRequest) return [leave]
        if (entity === StaffTimeEntry) return [entry]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    }

    const handler = createStaffPrivacyHandler(em as never)
    const userRequest = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'auth:user', id: USER_ID },
      lookup: {},
    }

    const exported = await handler.exportSubject(userRequest)
    expect(exported.related).toEqual([{ kind: 'staff:team_member', id: MEMBER_ID }])

    const strictBlocked = await handler.eraseSubject!(userRequest, { dryRun: false, mode: 'hard_delete' })
    expect(strictBlocked.blockers).toEqual([
      expect.objectContaining({
        table: 'staff_team_members',
        reason: 'legal_retention',
        canFallbackAnonymize: true,
      }),
    ])
    expect(em.nativeDelete).not.toHaveBeenCalled()

    const anonymized = await handler.eraseSubject!(userRequest, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    expect(anonymized.blockers).toEqual([])
    expect(anonymized.deleted).toBe(2) // address + pref
    expect(anonymized.anonymized).toBe(1) // decided leave request notes
    expect(leave.note).toBeNull()
    expect(leave.decisionComment).toBeNull()
    expect(anonymized.retained.map((r) => r.table)).toEqual(
      expect.arrayContaining(['staff_team_members', 'staff_leave_requests', 'staff_time_entries']),
    )
  })

  it('clears customer reporter and author copies on support tickets and task comments', async () => {
    const ticket = Object.assign(new StaffSupportTicket(), {
      id: '77777777-7777-4777-8777-777777777771',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      taskId: '77777777-7777-4777-8777-777777777770',
      reportedByCustomerUserId: PORTAL_USER_ID,
      customerSnapshot: { name: 'Jan Kowalski', email: 'jan@example.com' },
      customerRequestSnapshot: { subject: 'Help me', body: 'Personal details' },
      supportReference: 'SUP-1',
    })
    const comment = Object.assign(new StaffTimeTaskComment(), {
      id: '77777777-7777-4777-8777-777777777772',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      taskId: '77777777-7777-4777-8777-777777777770',
      authorKind: 'customer',
      authorCustomerUserId: PORTAL_USER_ID,
      authorDisplaySnapshot: { displayName: 'Jan Kowalski' },
      body: 'Follow-up comment',
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === StaffSupportTicket) return [ticket]
        if (entity === StaffTimeTaskComment) return [comment]
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
    }

    const handler = createStaffPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID },
        lookup: { emails: ['jan@example.com'] },
      },
      { dryRun: false, mode: 'anonymize' },
    )

    expect(result.anonymized).toBe(2)
    expect(ticket.customerSnapshot).toBeNull()
    expect(ticket.reportedByCustomerUserId).toBeNull()
    expect(ticket.customerRequestSnapshot).toEqual({ subject: '', body: '' })
    expect(comment.body).toBe('')
    expect(comment.authorCustomerUserId).toBeNull()
    expect(comment.authorDisplaySnapshot).toBeNull()
  })
})

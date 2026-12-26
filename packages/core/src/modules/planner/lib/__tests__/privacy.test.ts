import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { PlannerAvailabilityRule } from '../../data/entities'
import { privacy } from '../../privacy'
import { createPlannerPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

describe('plannerPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const memberId = '00000000-0000-4000-8000-000000000050'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares a valid privacy module declaration with planner_availability_rule_sets exempt', () => {
    const validated = validatePrivacyDeclaration('planner', privacy)
    expect(validated.dataClasses[0]?.id).toBe('planner.member_rules')
    expect(validated.dataClasses[0]?.subjectKinds).toEqual(['staff:team_member'])
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['team_member_id'])
    expect(validated.dataClasses[0]?.tables).toEqual(['planner_availability_rules'])
    expect(Object.keys(validated.exemptTables ?? {})).toEqual(['planner_availability_rule_sets'])
  })

  it('counts and exports member availability rules strictly for subjectType=member', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'rule-1',
        tenantId,
        organizationId: orgId,
        subjectType: 'member',
        subjectId: memberId,
        timezone: 'Europe/Warsaw',
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
        exdates: ['2026-12-25'],
        kind: 'availability',
        note: 'Standard shift',
        unavailabilityReasonEntryId: null,
        unavailabilityReasonValue: null,
        createdAt: new Date('2026-11-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
        deletedAt: null,
      },
    ])

    const handler = createPlannerPrivacyHandler({} as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'staff:team_member', id: memberId },
      lookup: {},
    }

    const count = await handler.countSubject!(request)
    expect(count).toEqual({
      sections: [{ key: 'planner_availability_rules', records: 1 }],
      files: 0,
    })

    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      PlannerAvailabilityRule,
      {
        subjectType: 'member',
        subjectId: memberId,
        tenantId,
        organizationId: orgId,
      },
      expect.anything(),
      { tenantId, organizationId: orgId },
    )

    const exported = await handler.exportSubject(request)
    expect(exported.sections[0]?.records[0]).toMatchObject({
      id: 'rule-1',
      subjectType: 'member',
      subjectId: memberId,
      timezone: 'Europe/Warsaw',
      note: 'Standard shift',
      organizationId: orgId,
    })
  })

  it('supports dryRun and deletes only member rules on erase', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'rule-1', subjectType: 'member', subjectId: memberId, tenantId, organizationId: orgId },
    ])
    const nativeDelete = jest.fn().mockResolvedValue(1)
    const handler = createPlannerPrivacyHandler({ nativeDelete } as any)
    const request = {
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'staff:team_member', id: memberId },
      lookup: {},
    }

    const dry = await handler.eraseSubject!(request, { dryRun: true })
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(dry.deleted).toBe(1)
    expect(dry.deletedRefs).toEqual([
      { entityType: 'planner:planner_availability_rule', recordId: 'rule-1', organizationId: orgId },
    ])
    expect(dry.tableBreakdown).toEqual([
      { table: 'planner_availability_rules', action: 'delete', count: 1 },
    ])

    const applied = await handler.eraseSubject!(request, { dryRun: false })
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledWith(PlannerAvailabilityRule, {
      id: { $in: ['rule-1'] },
      organizationId: orgId,
      subjectType: 'member',
      subjectId: memberId,
      tenantId,
    })
  })

  it('ignores non-team-member subject kinds', async () => {
    const handler = createPlannerPrivacyHandler({} as any)
    const result = await handler.countSubject!({
      scope: { tenantId },
      subject: { kind: 'auth:user', id: memberId },
      lookup: {},
    })
    expect(result).toEqual({ sections: [], files: 0 })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })
})

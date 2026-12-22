import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import { Report, ReportExecution, ReportMaterialization, ReportSchedule } from '../data/entities'
import { privacy } from '../privacy'
import {
  createReportsActorPrivacyHandler,
  createReportsResultCopiesPrivacyHandler,
  createReportsScheduleRecipientsPrivacyHandler,
} from '../lib/privacy'

const tenantId = '00000000-0000-4000-8000-000000000001'
const orgId = '00000000-0000-4000-8000-000000000002'
const userId = '00000000-0000-4000-8000-000000000010'
const otherUserId = '00000000-0000-4000-8000-000000000011'
const scope = { tenantId, organizationId: orgId }

function schedule(id: string, recipients: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id,
    tenantId,
    organizationId: orgId,
    reportId: '00000000-0000-4000-8000-000000000100',
    ownerUserId: otherUserId,
    name: `Schedule ${id}`,
    cadence: 'daily',
    timezone: 'UTC',
    enabled: true,
    recipientsJson: recipients,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: null,
    deletedAt: null,
    ...extra,
  }
}

describe('reports privacy declaration', () => {
  it('is valid and claims every reports table or exempts it with a reason', () => {
    const validated = validatePrivacyDeclaration('reports', privacy)
    expect(validated.dataClasses.map((dataClass) => dataClass.id)).toEqual([
      'reports.staff_attribution',
      'reports.schedule_recipients',
      'reports.result_copies',
    ])
    const claimed = validated.dataClasses.flatMap((dataClass) => dataClass.tables)
    expect(new Set(claimed).size).toBe(claimed.length)
    expect(Object.keys(validated.exemptTables ?? {}).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      'reports_embeds',
      'reports_snapshot_rows',
    ])
  })
})

describe('reportsActorPrivacyHandler', () => {
  it('reports owned artifacts as retained attribution and never writes', async () => {
    const em = {
      count: jest.fn(async (entity: unknown) => (entity === Report ? 2 : 0)),
      nativeUpdate: jest.fn(),
      nativeDelete: jest.fn(),
      flush: jest.fn(),
    }
    const handler = createReportsActorPrivacyHandler(em as never)
    const request = { scope, subject: { kind: 'auth:user', id: userId }, lookup: {} }

    expect(await handler.countSubject!(request)).toEqual({ sections: [{ key: 'reports_reports', records: 2 }], files: 0 })
    const result = await handler.eraseSubject!(request, { mode: 'anonymize' })
    expect(result.retained).toEqual([expect.objectContaining({ table: 'reports_reports', count: 2, reason: 'other_party' })])
    expect(result.deleted + result.anonymized).toBe(0)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('reportsScheduleRecipientsPrivacyHandler', () => {
  function setup(rows: ReturnType<typeof schedule>[], ownedCount = 0) {
    const em = {
      find: jest.fn(async (entity: unknown) => (entity === ReportSchedule ? rows : [])),
      count: jest.fn(async () => ownedCount),
      flush: jest.fn(async () => undefined),
    }
    return { em, handler: createReportsScheduleRecipientsPrivacyHandler(em as never) }
  }

  it('finds the schedules that send to the user id or to a lookup email (case-insensitive)', async () => {
    const rows = [
      schedule('s-user', [{ type: 'user', userId }, { type: 'role', roleId: '00000000-0000-4000-8000-000000000200' }]),
      schedule('s-email', [{ type: 'email', email: 'Jane.Doe@Example.com' }]),
      schedule('s-none', [{ type: 'email', email: 'someone@example.com' }]),
    ]
    const { handler } = setup(rows)
    const request = {
      scope,
      subject: { kind: 'auth:user', id: userId },
      lookup: { emails: ['jane.doe@example.com'] },
    }

    expect(await handler.countSubject!(request)).toEqual({ sections: [{ key: 'reports_schedules', records: 2 }], files: 0 })
    const exported = await handler.exportSubject(request)
    expect(exported.sections[0].records.map((record) => record.id)).toEqual(['s-user', 's-email'])
    expect(exported.sections[0].records[0].recipients).toEqual([{ type: 'user', userId }])
  })

  it('removes only the matching recipients and disables a schedule left without any', async () => {
    const keep = { type: 'email', email: 'keep@example.com' }
    const rows = [
      schedule('s-mixed', [{ type: 'email', email: 'jane@example.com' }, keep]),
      schedule('s-only', [{ type: 'email', email: 'JANE@example.com' }]),
    ]
    const { em, handler } = setup(rows)
    const request = { scope, lookup: { emails: ['jane@example.com'] } }

    const dryRun = await handler.eraseSubject!(request, { mode: 'anonymize', dryRun: true })
    expect(dryRun.anonymized).toBe(2)
    expect(em.flush).not.toHaveBeenCalled()
    expect(rows[0].recipientsJson).toHaveLength(2)

    const result = await handler.eraseSubject!(request, { mode: 'anonymize' })
    expect(result.anonymized).toBe(2)
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(rows[0].recipientsJson).toEqual([keep])
    expect(rows[0].enabled).toBe(true)
    expect(rows[1].recipientsJson).toEqual([])
    expect(rows[1].enabled).toBe(false)
  })

  it('keeps schedules the subject owns as retained attribution', async () => {
    const { handler } = setup([], 3)
    const request = { scope, subject: { kind: 'auth:user', id: userId }, lookup: {} }
    const result = await handler.eraseSubject!(request, { mode: 'anonymize' })
    expect(result.retained).toEqual([expect.objectContaining({ table: 'reports_schedules', count: 3, reason: 'other_party' })])
  })

  it('does nothing without a user subject or an email', async () => {
    const rows = [schedule('s-1', [{ type: 'email', email: 'jane@example.com' }])]
    const { em, handler } = setup(rows)
    const request = { scope, subject: { kind: 'customers:person', id: userId }, lookup: {} }
    expect(await handler.countSubject!(request)).toEqual({ sections: [], files: 0 })
    expect(em.find).not.toHaveBeenCalled()
  })
})

describe('reportsResultCopiesPrivacyHandler', () => {
  const ref = { entityType: 'customers:customer_person_profile', recordId: '00000000-0000-4000-8000-000000000300', organizationId: orgId }
  function context(refs: { deletedRefs?: typeof ref[]; anonymizedRefs?: typeof ref[] } = {}) {
    return {
      scope,
      mode: 'anonymize' as const,
      subjects: [],
      touchedRefs: [],
      deletedRefs: refs.deletedRefs ?? [],
      anonymizedRefs: refs.anonymizedRefs ?? [],
      filesToDelete: [],
    }
  }

  it('drops stored results and evicts the organization cache after an erasure', async () => {
    const em = {
      count: jest.fn(async (entity: unknown) => (entity === ReportExecution ? 4 : entity === ReportMaterialization ? 1 : 0)),
      nativeUpdate: jest.fn(async () => 1),
    }
    const cache = { get: jest.fn(), set: jest.fn(), deleteByTags: jest.fn(async () => 1) }
    const handler = createReportsResultCopiesPrivacyHandler(em as never, cache as never)

    const result = await handler.postErase!(context({ anonymizedRefs: [ref] }), { mode: 'anonymize' })
    expect(result.deleted).toBe(5)
    expect(cache.deleteByTags).toHaveBeenCalledWith([`reports:org:${orgId}`])
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      ReportExecution,
      expect.objectContaining({ tenantId, organizationId: orgId }),
      { resultJson: null, resultMetaJson: null },
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      ReportMaterialization,
      expect.objectContaining({ tenantId, organizationId: orgId, deletedAt: null }),
      expect.objectContaining({ resultJson: null, asOf: null, status: 'stale' }),
    )
  })

  it('changes nothing on a dry run or when nothing was erased', async () => {
    const em = { count: jest.fn(async () => 2), nativeUpdate: jest.fn() }
    const cache = { get: jest.fn(), set: jest.fn(), deleteByTags: jest.fn() }
    const handler = createReportsResultCopiesPrivacyHandler(em as never, cache as never)

    expect((await handler.postErase!(context({ deletedRefs: [ref] }), { mode: 'hard_delete', dryRun: true })).deleted).toBe(4)
    expect((await handler.postErase!(context(), { mode: 'anonymize' })).deleted).toBe(0)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(cache.deleteByTags).not.toHaveBeenCalled()
  })
})

import { base64EncodedLength, buildEmailAttachments } from '../lib/email-attachments'
import { canManageShare, type FolderAclContext, type ReportFolderRecord } from '../lib/folder-acl'
import { findMissingBoundParams, findMissingEmbedBindings } from '../lib/embed-spots'
import { classifyRunError } from '../lib/run-errors'
import { ParameterError } from '../lib/parameters'
import { DatasetNotAggregatableError } from '../lib/sql/errors'
import { UnsupportedFilterError } from '../lib/query-translator'
import { featureFingerprint, planRecipientDelivery } from '../lib/schedule-delivery'
import { readJobTenantId } from '../lib/queues'
import { evaluateSchedulePolicy } from '../commands/schedule'
import {
  advanceStaleSchedules,
  buildReportsSchedulerRegistrations,
  readScheduleTickSeconds,
  stableScheduleUuid,
} from '../setup'

jest.mock('@open-mercato/queue', () => ({ createModuleQueue: jest.fn() }))

describe('F-A1 — scheduler registration', () => {
  test('runner every tick and prune daily, with stable uuid ids per tenant', () => {
    const regs = buildReportsSchedulerRegistrations('t1', 60)
    expect(regs.map((r) => r.targetQueue)).toEqual(['reports-schedule-runner', 'reports-executions-prune', 'reports-materialize-refresh'])
    expect(regs[2]).toMatchObject({ scheduleType: 'interval', scheduleValue: '60s', scopeType: 'tenant', tenantId: 't1' })
    expect(regs[0]).toMatchObject({ scheduleType: 'interval', scheduleValue: '60s', scopeType: 'tenant', tenantId: 't1', sourceModule: 'reports' })
    expect(regs[1]).toMatchObject({ scheduleType: 'cron', scopeType: 'tenant' })
    expect(regs[0].id).toBe(stableScheduleUuid('reports:schedule-runner:t1'))
    expect(regs[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(buildReportsSchedulerRegistrations('t2', 60)[0].id).not.toBe(regs[0].id)
  })

  test('tick reads OM_REPORTS_SCHEDULE_TICK_S with a 30s floor', () => {
    expect(readScheduleTickSeconds({} as NodeJS.ProcessEnv)).toBe(60)
    expect(readScheduleTickSeconds({ OM_REPORTS_SCHEDULE_TICK_S: '120' } as NodeJS.ProcessEnv)).toBe(120)
    expect(readScheduleTickSeconds({ OM_REPORTS_SCHEDULE_TICK_S: '5' } as NodeJS.ProcessEnv)).toBe(30)
    expect(readScheduleTickSeconds({ OM_REPORTS_SCHEDULE_TICK_S: 'x' } as NodeJS.ProcessEnv)).toBe(60)
  })

  test('stale schedules jump to their next future occurrence (no catch-up burst)', async () => {
    const now = new Date('2026-12-03T10:00:00Z')
    const stale = { cadence: 'daily@09:00', timezone: 'UTC', nextRunAt: new Date('2026-11-01T09:00:00Z') }
    const em = { find: jest.fn().mockResolvedValue([stale]), flush: jest.fn() }
    const advanced = await advanceStaleSchedules(em as never, 't1', now)
    expect(advanced).toBe(1)
    expect(stale.nextRunAt.getTime()).toBeGreaterThan(now.getTime())
    expect(em.find.mock.calls[0][1]).toMatchObject({ tenantId: 't1', enabled: true })
  })

  test('scheduler-dispatched jobs carry the tenant scope', () => {
    expect(readJobTenantId({ payload: { tenantId: 't1' } })).toBe('t1')
    expect(readJobTenantId({ payload: { scope: { tenantId: 't2' } } })).toBe('t2')
    expect(readJobTenantId({ payload: {} })).toBeNull()
  })
})

describe('F-A4 — empty embed bindings', () => {
  const bindings = {
    company: { source: 'record-field' as const, recordField: 'company.id' },
    status: { source: 'literal' as const, value: 'open' },
  }
  test('client: empty bound record field blocks the run', () => {
    expect(findMissingEmbedBindings(bindings, { company: { id: '' } })).toEqual(['company'])
    expect(findMissingEmbedBindings(bindings, {})).toEqual(['company'])
    expect(findMissingEmbedBindings(bindings, { company: { id: 'c1' } })).toEqual([])
  })
  test('server: run params must carry every record-field-bound key', () => {
    expect(findMissingBoundParams(bindings, {})).toEqual(['company'])
    expect(findMissingBoundParams(bindings, { company: '  ' })).toEqual(['company'])
    expect(findMissingBoundParams(bindings, { company: 'c1' })).toEqual([])
  })
})

describe('F-A5 — schedule policy and delivery plan', () => {
  const author = new Set(['reports.view', 'reports.schedule', 'reports.export'])
  const admin = new Set(['reports.*'])
  test('scheduling requires reports.export', () => {
    expect(evaluateSchedulePolicy(new Set(['reports.schedule']), 'recipient', [])).toBe('export_feature_required')
  })
  test('run as owner and external emails are admin-only', () => {
    expect(evaluateSchedulePolicy(author, 'owner', [])).toBe('run_as_owner_requires_admin')
    expect(evaluateSchedulePolicy(author, 'recipient', [{ type: 'email' }])).toBe('external_recipients_require_run_as_owner')
    expect(evaluateSchedulePolicy(admin, 'recipient', [{ type: 'email' }])).toBe('external_recipients_require_run_as_owner')
    expect(evaluateSchedulePolicy(admin, 'owner', [{ type: 'email' }])).toBeNull()
    expect(evaluateSchedulePolicy(author, 'recipient', [{ type: 'user' }])).toBeNull()
  })
  test('plan groups by feature set only on organization-scoped datasets', () => {
    const evals = [
      { userId: 'a', email: 'a@x', allowed: true, userFeatures: new Set(['x', 'y']) },
      { userId: 'b', email: 'b@x', allowed: true, userFeatures: new Set(['y', 'x']) },
      { userId: 'c', email: 'c@x', allowed: false, userFeatures: new Set(['x']) },
    ]
    expect(planRecipientDelivery(evals, undefined)).toEqual({
      groups: [{ runAsUserId: 'a', emails: ['a@x'], userIds: ['a'] }, { runAsUserId: 'b', emails: ['b@x'], userIds: ['b'] }],
      skipped: ['c@x'],
    })
    expect(planRecipientDelivery(evals, 'organization').groups).toEqual([{ runAsUserId: 'a', emails: ['a@x', 'b@x'], userIds: ['a', 'b'] }])
    expect(featureFingerprint(new Set(['x', 'y']))).toBe(featureFingerprint(new Set(['y', 'x'])))
  })
})

describe('F-A8 — user errors map to 400 codes', () => {
  test('missing required parameter', () => {
    expect(classifyRunError(new ParameterError('from', 'required parameter missing'))?.error).toMatchObject({ code: 'parameter_required', parameter: 'from' })
    expect(classifyRunError(new ParameterError('from', 'bad'))?.error.code).toBe('parameter_invalid')
  })
  test('unsupported filter', () => {
    expect(classifyRunError(new UnsupportedFilterError('or'))?.error.code).toBe('unsupported_filter')
  })
  test('a dataset refusal keeps its reason (snapshot_unsupported, encrypted_sort_too_large)', () => {
    expect(classifyRunError(new DatasetNotAggregatableError('snapshot_unsupported', 'no buckets'))?.error).toEqual({
      code: 'dataset_not_aggregatable',
      message: 'no buckets',
      reason: 'snapshot_unsupported',
    })
  })
  test('anything else stays a 500', () => {
    expect(classifyRunError(new Error('boom'))).toBeNull()
  })
})

describe('F-A13 — hygiene', () => {
  test('attachment limit counts base64 size', () => {
    expect(base64EncodedLength(3)).toBe(4)
    expect(base64EncodedLength(4)).toBe(8)
    const body = Buffer.alloc(900)
    const out = buildEmailAttachments('r', [{ body, contentType: 'text/csv', fileExtension: 'csv' }], 1000)
    expect(out.omitted).toEqual(['csv'])
    expect(buildEmailAttachments('r', [{ body, contentType: 'text/csv', fileExtension: 'csv' }], 1200).attachments).toHaveLength(1)
  })

  const folder: ReportFolderRecord = { id: 'f1', kind: 'private', ownerUserId: 'owner', organizationId: 'o1', tenantId: 't1' }
  function ctx(userId: string, features: string[] = ['reports.view']): FolderAclContext {
    return {
      userId,
      roleIds: new Set(),
      userFeatures: new Set(features),
      shares: [{ id: 's1', folderId: 'f1', principalType: 'user', principalId: 'editor', permission: 'edit' }],
    }
  }
  test('edit-share holders cannot remove shares the owner granted', () => {
    expect(canManageShare(folder, ctx('editor'), { grantedByUserId: 'owner' })).toBe(false)
    expect(canManageShare(folder, ctx('editor'), { grantedByUserId: 'editor' })).toBe(true)
    expect(canManageShare(folder, ctx('owner'), { grantedByUserId: 'owner' })).toBe(true)
    expect(canManageShare(folder, ctx('admin', ['reports.admin']), { grantedByUserId: 'owner' })).toBe(true)
    expect(canManageShare(folder, ctx('stranger'), { grantedByUserId: 'editor' })).toBe(false)
  })
})

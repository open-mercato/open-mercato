import { ScheduledJob, ScheduledJobExecution, ScheduledJobOccurrence } from '../../data/entities'
import { createActorPrivacyHandler } from '../actorPrivacy'

it('accounts for both scoped schedule actor references during staff erasure', async () => {
  const scope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
  }
  const subject = { kind: 'auth:user', id: '33333333-3333-4333-8333-333333333333' }
  const count = jest.fn(async () => 1)
  const handler = createActorPrivacyHandler({ count } as never)
  const request = { scope, subject, lookup: {} }

  const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
  expect(preview.blockers).toEqual([
    expect.objectContaining({ table: 'scheduled_jobs', count: 1, requiresRootRef: subject }),
    expect.objectContaining({ table: 'scheduled_job_occurrences', count: 1, requiresRootRef: subject }),
    expect.objectContaining({ table: 'scheduled_job_executions', count: 1, requiresRootRef: subject }),
  ])
  const fallback = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })
  expect(fallback.blockers).toEqual([])
  expect(fallback.retained).toEqual([
    expect.objectContaining({ table: 'scheduled_jobs', count: 1, requiresRootRef: subject }),
    expect.objectContaining({ table: 'scheduled_job_occurrences', count: 1, requiresRootRef: subject }),
    expect.objectContaining({ table: 'scheduled_job_executions', count: 1, requiresRootRef: subject }),
  ])
  expect(count).toHaveBeenCalledWith(ScheduledJob, {
    ...scope,
    $or: [{ createdByUserId: subject.id }, { updatedByUserId: subject.id }],
  })
  expect(count).toHaveBeenCalledWith(ScheduledJobOccurrence, {
    ...scope,
    $or: [{ triggeredByUserId: subject.id }, { resolvedByUserId: subject.id }],
  })
  expect(count).toHaveBeenCalledWith(ScheduledJobExecution, { ...scope, triggeredByUserId: subject.id })
})

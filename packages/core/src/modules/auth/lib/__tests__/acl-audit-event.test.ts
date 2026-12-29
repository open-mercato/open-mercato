import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitAuthEvent, eventsConfig } from '../../events'
import { publishAclChangeFromAuditLog } from '../acl-audit-event'

jest.mock('../../events', () => ({
  ...jest.requireActual('../../events'),
  emitAuthEvent: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: jest.fn() }))

const emit = jest.mocked(emitAuthEvent)
const reportError = jest.fn()
const log = {
  id: '958acb24-ca31-4f5c-b6b8-ad522a8788ad',
  resourceId: '23b69ec3-8190-454d-925b-0f865ad78344',
  actorUserId: '994100b4-9f7f-4d60-bfc3-1edcb35529bb',
  tenantId: 'b6dd2211-9981-48cf-b67a-124582c98451',
  organizationId: null,
  contextJson: { effect: 'granted', target: { name: 'Private label' } },
}

beforeEach(() => {
  jest.clearAllMocks()
})

it.each([
  ['role', 'auth.role_acl', 'auth.role_acl.updated'],
  ['user', 'auth.user_acl', 'auth.user_acl.updated'],
] as const)('publishes the %s ACL change with the persisted audit scope and ID', async (targetKind, resourceKind, eventId) => {
  await expect(publishAclChangeFromAuditLog({ ...log, resourceKind })).resolves.toBe(log.id)

  expect(emit).toHaveBeenCalledWith(
    eventId,
    {
      actionLogId: log.id,
      actorUserId: log.actorUserId,
      targetKind,
      targetId: log.resourceId,
      tenantId: log.tenantId,
      organizationId: null,
      effect: 'granted',
    },
    { persistent: true, tenantId: log.tenantId, organizationId: null },
  )
  expect(eventsConfig.events.find((event) => event.id === eventId)).toMatchObject({ excludeFromTriggers: true })
})

it('returns a sanitized-only audit ID without publishing an ACL change', async () => {
  const entry = { ...log, resourceKind: 'auth.user_acl', contextJson: { sanitizedRequest: { features: ['auth.view'] } } }
  await expect(publishAclChangeFromAuditLog(entry)).resolves.toBe(log.id)
  expect(emit).not.toHaveBeenCalled()
})

it('returns null when the command did not write an audit entry', async () => {
  await expect(publishAclChangeFromAuditLog(null)).resolves.toBeNull()
  expect(emit).not.toHaveBeenCalled()
})

it('reports event delivery failure and preserves the committed audit ID', async () => {
  const error = new Error('[internal] event delivery failed')
  emit.mockRejectedValueOnce(error)
  jest.mocked(getTelemetryRuntime).mockReturnValueOnce({ reportError } as ReturnType<typeof getTelemetryRuntime>)

  await expect(publishAclChangeFromAuditLog({ ...log, resourceKind: 'auth.role_acl' })).resolves.toBe(log.id)
  expect(reportError).toHaveBeenCalledWith(error, { module: 'auth', code: 'auth.acl_change_event_failed' })
})

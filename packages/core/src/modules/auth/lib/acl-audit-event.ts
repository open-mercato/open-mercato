import { z } from 'zod'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitAuthEvent } from '../events'

const actionLogIdSchema = z.object({ id: z.string().uuid() })
const aclChangeLogSchema = z.object({
  resourceKind: z.enum(['auth.role_acl', 'auth.user_acl']),
  resourceId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  actorUserId: z.string().uuid().nullable(),
  contextJson: z.object({ effect: z.enum(['granted', 'changed', 'revoked']) }),
})

export async function publishAclChangeFromAuditLog(logEntry: unknown): Promise<string | null> {
  const identifier = actionLogIdSchema.safeParse(logEntry)
  if (!identifier.success) return null

  const actionLogId = identifier.data.id
  const change = aclChangeLogSchema.safeParse(logEntry)
  if (!change.success) return actionLogId

  const { resourceKind, resourceId, tenantId, organizationId, actorUserId, contextJson } = change.data
  const targetKind = resourceKind === 'auth.role_acl' ? 'role' : 'user'
  const eventId = targetKind === 'role' ? 'auth.role_acl.updated' : 'auth.user_acl.updated'
  try {
    await emitAuthEvent(eventId, {
      actionLogId,
      actorUserId,
      targetKind,
      targetId: resourceId,
      tenantId,
      organizationId,
      effect: contextJson.effect,
    }, { persistent: true, tenantId, organizationId })
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.acl_change_event_failed' })
    } catch {
      // Telemetry reporting on a committed ACL write must never turn a saved change into a failure.
    }
  }
  return actionLogId
}

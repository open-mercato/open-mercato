import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { FieldRevealedEventPayload } from '../services/fieldReveal'

export const metadata = {
  event: 'access_scopes.field.revealed',
  persistent: true,
  id: 'access_scopes:field-revealed-audit',
}

export const FIELD_REVEAL_AUDIT_COMMAND_ID = 'access_scopes.field.revealed'
export const FIELD_REVEAL_AUDIT_RESOURCE_KIND = 'access_scopes.field_reveal'

const logger = createLogger('access_scopes.field_reveal_audit')

type ActionLogWriter = {
  log: (input: Record<string, unknown>) => Promise<unknown>
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

function resolveActionLog(ctx: ResolverContext): ActionLogWriter | null {
  try {
    const service = ctx.resolve<Partial<ActionLogWriter> | null>('actionLogService')
    return typeof service?.log === 'function' ? service as ActionLogWriter : null
  } catch {
    return null
  }
}

function isRevealPayload(value: unknown): value is FieldRevealedEventPayload {
  if (!value || typeof value !== 'object') return false
  const payload = value as Partial<FieldRevealedEventPayload>
  return typeof payload.tenantId === 'string'
    && typeof payload.userId === 'string'
    && typeof payload.entityId === 'string'
    && typeof payload.recordId === 'string'
    && typeof payload.field === 'string'
}

/** Writes one audit log entry per reveal: actor, record and field. The value is never part of the event or the entry. */
export default async function handle(payload: unknown, ctx: ResolverContext): Promise<void> {
  if (!isRevealPayload(payload)) return
  const actionLog = resolveActionLog(ctx)
  if (!actionLog) {
    logger.warn('Audit logs are unavailable; a field reveal was not recorded in the action log', {
      entityId: payload.entityId,
      field: payload.field,
    })
    return
  }
  const { translate } = await resolveTranslations()
  await actionLog.log({
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
    actorUserId: payload.userId,
    commandId: FIELD_REVEAL_AUDIT_COMMAND_ID,
    actionLabel: translate('access_scopes.audit.fieldReveal', 'Reveal protected field'),
    resourceKind: FIELD_REVEAL_AUDIT_RESOURCE_KIND,
    resourceId: payload.recordId,
    relatedResourceKind: payload.entityId,
    relatedResourceId: payload.recordId,
    executionState: 'done',
    context: {
      entityId: payload.entityId,
      recordId: payload.recordId,
      field: payload.field,
      apiKeyId: payload.apiKeyId,
      revealedAt: payload.revealedAt,
    },
  })
}

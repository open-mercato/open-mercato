import type { EntityManager } from '@mikro-orm/postgresql'
import { markSystemAuthContext } from '@open-mercato/shared/lib/access/subject'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseDecryptedFieldValue, type TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { ApplyEventDeps, PersonEmailMatcherService } from './apply-normalized-event'
import { createAutoCreatePeopleHandler } from './auto-create-people'
import type { DemotionDeps, HubCommandRunner, HubEventEmitter, HubInteractionReader, HubQueueDispatcher } from './demotion'
import type { InteractionSnapshotRow } from './interaction-status'
import {
  enqueueDemote,
  enqueueInboundWork,
  enqueueOutbound,
} from './queues'

const logger = createLogger('calendar_sync').child({ component: 'runtime-deps' })

export type ResolverLike = {
  resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }) => T
  container?: ResolverLike
}

function tryResolve<T>(resolver: ResolverLike, name: string): T | null {
  try {
    return resolver.resolve<T>(name, { allowUnregistered: true }) ?? null
  } catch {
    return null
  }
}

export type IntegrationStateServiceLike = {
  isEnabled(integrationId: string, scope: { tenantId: string; organizationId: string }): Promise<boolean>
}

export type IntegrationLogServiceLike = {
  write(input: {
    integrationId: string
    level: 'info' | 'warn' | 'error'
    message: string
    code?: string
    scopeEntityType?: string
    scopeEntityId?: string
    payload?: Record<string, unknown>
  }, scope: { tenantId: string; organizationId: string }): Promise<unknown>
}

export type ProgressServiceLike = {
  updateProgress?(jobId: string, input: { processedCount?: number; totalCount?: number | null; statusText?: string }, ctx: { tenantId: string; organizationId?: string | null; userId?: string | null }): Promise<unknown>
  completeJob?(jobId: string, input: { resultSummary?: Record<string, unknown> }, ctx: { tenantId: string; organizationId?: string | null; userId?: string | null }): Promise<unknown>
  failJob?(jobId: string, input: { errorMessage: string }, ctx: { tenantId: string; organizationId?: string | null; userId?: string | null }): Promise<unknown>
}

type CustomerInteractionAccessLike = {
  resolvePersonLabels: NonNullable<HubInteractionReader['resolvePersonLabels']>
  toStoredSyncedFields: (input: Record<string, unknown>) => Record<string, unknown>
}

function fallbackToStoredSyncedFields(row: Record<string, unknown>): Record<string, unknown> {
  return {
    interactionType: row.interactionType ?? null,
    title: typeof row.title === 'string' ? row.title.trim() : null,
    body: row.body ?? null,
    status: row.status ?? null,
    scheduledAt: row.scheduledAt ? new Date(String(row.scheduledAt)).toISOString() : null,
    occurredAt: row.occurredAt ? new Date(String(row.occurredAt)).toISOString() : null,
    durationMinutes: row.durationMinutes ?? null,
    allDay: Boolean(row.allDay),
    timezone: row.timezone ?? null,
    location: row.location ?? null,
    meetingUrl: row.meetingUrl ?? null,
    meetingProvider: row.meetingProvider ?? null,
    meetingDetails: row.meetingDetails ?? null,
    participants: row.participants ?? [],
    linkedEntities: row.linkedEntities ?? [],
    entityId: row.entityId ?? null,
    dealId: row.dealId ?? null,
    ownerUserId: row.ownerUserId ?? null,
    visibility: row.visibility ?? null,
    priority: row.priority ?? null,
    recurrenceRule: row.recurrenceRule ?? null,
    recurrenceEnd: row.recurrenceEnd ? new Date(String(row.recurrenceEnd)).toISOString() : null,
    reminderMinutes: row.reminderMinutes ?? null,
    guestPermissions: row.guestPermissions ?? null,
    customFields: row.customFields ?? null,
  }
}

export function createRuntimeInteractionReader(resolver: ResolverLike, baseEm: EntityManager): HubInteractionReader {
  const access = tryResolve<CustomerInteractionAccessLike>(resolver, 'customerInteractionAccess')
  const toStoredSyncedFields = access?.toStoredSyncedFields
    ? (row: Record<string, unknown>) => access.toStoredSyncedFields(row)
    : fallbackToStoredSyncedFields

  return {
    toStoredSyncedFields,
    async resolvePersonLabels(input) {
      if (!access?.resolvePersonLabels) throw new Error('[internal] CRM person resolution unavailable')
      return access.resolvePersonLabels(input)
    },
    async findById({ interactionId, tenantId, organizationId, includeDeleted, em }) {
      const targetEm = em ?? baseEm.fork()
      const conn = typeof targetEm.getConnection === 'function' ? targetEm.getConnection() : null
      if (!conn || typeof conn.execute !== 'function') return null
      const rows = (await conn.execute(
        `select id, entity_id, interaction_type, title, body, status, scheduled_at, occurred_at,
                duration_minutes, all_day, timezone, location, meeting_url, meeting_provider,
                meeting_details, participants, linked_entities, deal_id, owner_user_id,
                visibility, priority, recurrence_rule, recurrence_end, reminder_minutes,
                guest_permissions, updated_at, deleted_at
         from customer_interactions
         where id = ? and tenant_id = ? and organization_id = ?
         ${includeDeleted ? '' : 'and deleted_at is null'}
         limit 1`,
        [interactionId, tenantId, organizationId],
        'all',
        targetEm.getTransactionContext?.(),
      )) as Array<Record<string, unknown>>
      const raw = rows?.[0]
      if (!raw) return null

      let mapped: Record<string, unknown> = {
        id: String(raw.id),
        entityId: raw.entity_id ? String(raw.entity_id) : null,
        interactionType: raw.interaction_type ? String(raw.interaction_type) : null,
        title: raw.title != null ? String(raw.title) : null,
        body: raw.body != null ? String(raw.body) : null,
        status: raw.status ? String(raw.status) : null,
        scheduledAt: raw.scheduled_at ? new Date(String(raw.scheduled_at)) : null,
        occurredAt: raw.occurred_at ? new Date(String(raw.occurred_at)) : null,
        durationMinutes: raw.duration_minutes != null ? Number(raw.duration_minutes) : null,
        allDay: Boolean(raw.all_day),
        timezone: raw.timezone != null ? String(raw.timezone) : null,
        location: raw.location != null ? String(raw.location) : null,
        meetingUrl: raw.meeting_url != null ? String(raw.meeting_url) : null,
        meetingProvider: raw.meeting_provider != null ? String(raw.meeting_provider) : null,
        meetingDetails: (raw.meeting_details as Record<string, unknown> | null) ?? null,
        participants: (raw.participants as Array<Record<string, unknown>> | null) ?? null,
        linkedEntities: (raw.linked_entities as Array<{ type: string; id: string }> | null) ?? null,
        dealId: raw.deal_id ? String(raw.deal_id) : null,
        ownerUserId: raw.owner_user_id ? String(raw.owner_user_id) : null,
        visibility: raw.visibility != null ? String(raw.visibility) : null,
        priority: raw.priority != null ? String(raw.priority) : null,
        recurrenceRule: raw.recurrence_rule != null ? String(raw.recurrence_rule) : null,
        recurrenceEnd: raw.recurrence_end ? new Date(String(raw.recurrence_end)) : null,
        reminderMinutes: raw.reminder_minutes != null ? Number(raw.reminder_minutes) : null,
        guestPermissions: (raw.guest_permissions as Record<string, unknown> | null) ?? null,
        updatedAt: raw.updated_at ? new Date(String(raw.updated_at)) : new Date(),
        deletedAt: raw.deleted_at ? new Date(String(raw.deleted_at)) : null,
      }

      const encryptionService = tryResolve<TenantDataEncryptionService>(resolver, 'tenantEncryptionService')
      if (encryptionService) {
        mapped = await encryptionService.decryptEntityPayload(
          'customers:customer_interaction',
          mapped,
          tenantId,
          organizationId,
          { em: targetEm },
        )
        for (const field of ['participants', 'meetingDetails']) {
          const value = mapped[field]
          if (typeof value === 'string') mapped[field] = parseDecryptedFieldValue(value)
        }
      }

      return mapped as unknown as InteractionSnapshotRow
    },
  }
}

export function createRuntimeCommandRunner(resolver: ResolverLike): HubCommandRunner {
  const commandBus = tryResolve<{
    execute: (
      commandId: string,
      opts: { input: unknown; ctx: Record<string, unknown> },
    ) => Promise<{ result: unknown }>
  }>(resolver, 'commandBus')

  return {
    async execute<TResult = unknown>(
      commandId: string,
      input: Record<string, unknown>,
      options?: {
        tenantId: string
        organizationId: string
        userId?: string | null
        syncOrigin?: string
        beforeTransactionalWrite?: (txEm: EntityManager) => Promise<void>
      },
    ): Promise<TResult> {
      if (!commandBus) {
        throw new Error(`[internal] commandBus unavailable for ${commandId}`)
      }
      const res = await commandBus.execute(commandId, {
        input,
        ctx: {
          container: resolver.container ?? resolver,
          syncOrigin: options?.syncOrigin,
          auth: markSystemAuthContext({
            sub: 'system:calendar_sync',
            tenantId: options?.tenantId ?? null,
            orgId: options?.organizationId ?? null,
            isSuperAdmin: true,
            roles: ['system'],
          }, 'calendar_sync'),
          organizationScope: {
            tenantId: options?.tenantId,
            selectedId: options?.organizationId,
            filterIds: options?.organizationId ? [options.organizationId] : [],
            allowedIds: options?.organizationId ? [options.organizationId] : [],
          },
          selectedOrganizationId: options?.organizationId ?? null,
          organizationIds: options?.organizationId ? [options.organizationId] : [],
          ...(options?.beforeTransactionalWrite
            ? { beforeTransactionalWrite: options.beforeTransactionalWrite }
            : {}),
        },
      })
      return res.result as TResult
    },
  }
}

export function createRuntimeEventEmitter(resolver: ResolverLike): HubEventEmitter {
  const eventBus = tryResolve<{
    emit: (event: string, payload: Record<string, unknown>) => Promise<void>
  }>(resolver, 'eventBus')

  return {
    async emit(event, payload) {
      if (!eventBus) return
      try {
        await eventBus.emit(event, payload)
      } catch {
        const attributes = { event }
        const message = 'Failed to emit calendar_sync event'
        logger.warn(message, attributes)
        reportTelemetryError(new Error(`[internal] ${message}`), {
          module: 'calendar_sync',
          code: 'calendar_sync.event_emit_failed',
          attributes,
        })
      }
    },
  }
}

export function createRuntimeQueueDispatcher(): HubQueueDispatcher {
  return {
    async enqueueReplace({ connectionId, tenantId, linkId }) {
      await enqueueInboundWork({ kind: 'replace', connectionId, tenantId, linkId })
    },
    async enqueueOutbound({ connectionId, tenantId, organizationId, interactionId, linkId }) {
      await enqueueOutbound({ connectionId, tenantId, organizationId, interactionId, linkId })
    },
    async enqueueDemote({ tenantId, organizationId, interactionId }) {
      await enqueueDemote({ tenantId, organizationId, interactionId })
    },
  }
}

export function resolvePersonMatcher(resolver: ResolverLike): PersonEmailMatcherService | null {
  const matcher = tryResolve<{
    matchPeopleByEmails(
      emails: string[],
      scope: { tenantId: string; organizationId: string },
    ): Promise<Array<{ id: string; email: string; displayName: string | null }>>
  }>(resolver, 'customerPersonEmailMatcher')
  if (!matcher) return null
  return {
    async matchPeopleByEmails({ emails, tenantId, organizationId }) {
      const matches = await matcher.matchPeopleByEmails(emails, { tenantId, organizationId })
      return matches.map(({ id, email, displayName }) => ({ personId: id, email, displayName }))
    },
  }
}

export function createRuntimeApplyDeps(resolver: ResolverLike, em: EntityManager): ApplyEventDeps {
  const commands = createRuntimeCommandRunner(resolver)
  const personMatcher = resolvePersonMatcher(resolver)
  return {
    em,
    commands,
    interactions: createRuntimeInteractionReader(resolver, em),
    personMatcher,
    autoCreatePeople: createAutoCreatePeopleHandler({ em, commands, personMatcher }),
    events: createRuntimeEventEmitter(resolver),
    queues: createRuntimeQueueDispatcher(),
  }
}

export function createRuntimeDemotionDeps(resolver: ResolverLike, em: EntityManager): DemotionDeps {
  return {
    em,
    commands: createRuntimeCommandRunner(resolver),
    interactions: createRuntimeInteractionReader(resolver, em),
    events: createRuntimeEventEmitter(resolver),
    queues: createRuntimeQueueDispatcher(),
  }
}

export function resolveIntegrationStateService(resolver: ResolverLike): IntegrationStateServiceLike | null {
  return tryResolve<IntegrationStateServiceLike>(resolver, 'integrationStateService')
}

export function resolveIntegrationLogService(resolver: ResolverLike): IntegrationLogServiceLike | null {
  return tryResolve<IntegrationLogServiceLike>(resolver, 'integrationLogService')
}

export function resolveProgressService(resolver: ResolverLike): ProgressServiceLike | null {
  return tryResolve<ProgressServiceLike>(resolver, 'progressService')
}

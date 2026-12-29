import type { EntityManager } from '@mikro-orm/core'
import { z } from 'zod'

type SqlExecutor = {
  execute: <Result>(sql: string, params: unknown[]) => Promise<Result>
}

export type OccurrenceAuthority = {
  occurrenceId: string
  scheduleId: string
  scopeType: 'system' | 'organization' | 'tenant'
  tenantId: string | null
  organizationId: string | null
  triggerRevision: number
  scheduledAt: string
}

const occurrenceEnvelopeSchema = z.object({
  occurrenceId: z.uuid(),
  scheduleId: z.guid(),
  triggerRevision: z.number().int().positive().max(2_147_483_647),
  scheduledAt: z.iso.datetime({ offset: true }),
  triggerType: z.enum(['scheduled', 'manual']).optional(),
  triggeredByUserId: z.string().uuid().nullable().optional(),
}).and(z.discriminatedUnion('scopeType', [
  z.object({ scopeType: z.literal('system'), tenantId: z.null(), organizationId: z.null() }),
  z.object({ scopeType: z.literal('tenant'), tenantId: z.uuid(), organizationId: z.null() }),
  z.object({ scopeType: z.literal('organization'), tenantId: z.uuid(), organizationId: z.uuid() }),
]))

export function parseOccurrenceAuthority(payload: unknown): OccurrenceAuthority | null {
  if (!payload || typeof payload !== 'object') return null
  const hasOccurrenceFields = ('occurrenceId' in payload && payload.occurrenceId !== undefined)
    || ('triggerRevision' in payload && payload.triggerRevision !== undefined)
    || ('scheduledAt' in payload && payload.scheduledAt !== undefined)
  if (!hasOccurrenceFields) return null

  const result = occurrenceEnvelopeSchema.safeParse(payload)
  if (!result.success) throw new Error('[internal] Invalid scheduler occurrence execution envelope')
  return result.data
}

const authorityPredicate = `occ.id = ?
  and occ.scheduled_job_id = ?
  and occ.scope_type = ?
  and occ.tenant_id is not distinct from ?::uuid
  and occ.organization_id is not distinct from ?::uuid
  and occ.trigger_revision = ?
  and occ.scheduled_at = ?::timestamptz`

const liveSchedulePredicate = `schedule.id = occ.scheduled_job_id
  and schedule.scope_type = occ.scope_type
  and schedule.tenant_id is not distinct from occ.tenant_id
  and schedule.organization_id is not distinct from occ.organization_id
  and schedule.trigger_revision = occ.trigger_revision
  and schedule.is_enabled
  and schedule.deleted_at is null`

function authorityParams(authority: OccurrenceAuthority): unknown[] {
  return [
    authority.occurrenceId, authority.scheduleId, authority.scopeType, authority.tenantId,
    authority.organizationId, authority.triggerRevision, authority.scheduledAt,
  ]
}

function getSqlExecutor(em: EntityManager): SqlExecutor {
  return em.getConnection() as unknown as SqlExecutor
}

export async function claimScheduledJobOccurrence(
  em: EntityManager,
  authority: OccurrenceAuthority,
): Promise<string | null> {
  const rows = await getSqlExecutor(em).execute<Array<{ claim_token: string }>>(
    `update scheduled_job_occurrences as occ
     set execution_state = 'claimed',
         delivery_state = 'accepted',
         queue_job_id = coalesce(occ.queue_job_id, 'occ-' || occ.id::text),
         attention_reason = null,
         claimed_at = clock_timestamp(),
         updated_at = clock_timestamp()
     where ${authorityPredicate}
       and (
         occ.execution_state = 'pending'
         or (
           occ.execution_state = 'attention_required'
           and occ.attention_reason in ('publish_attempts_exhausted', 'publish_confirmation_unknown')
           and occ.resolved_at is null
         )
       )
       and exists (
         select 1 from scheduled_jobs as schedule
         where ${liveSchedulePredicate}
         for share
       )
     returning occ.claimed_at::text as claim_token`,
    authorityParams(authority),
  )
  return rows[0]?.claim_token ?? null
}

export async function renewScheduledJobOccurrence(
  em: EntityManager,
  authority: OccurrenceAuthority,
  claimToken: string,
): Promise<void> {
  await getSqlExecutor(em).execute(
    `update scheduled_job_occurrences as occ
     set updated_at = clock_timestamp()
     where ${authorityPredicate}
       and occ.execution_state = 'claimed'
       and occ.claimed_at = ?::timestamptz`,
    [...authorityParams(authority), claimToken],
  )
}

export async function settleScheduledJobOccurrence(
  em: EntityManager,
  authority: OccurrenceAuthority,
  state: 'completed' | 'failed' | 'skipped',
  options: { claimToken: string; attentionReason?: string | null },
): Promise<void> {
  await getSqlExecutor(em).execute(
    `update scheduled_job_occurrences as occ
     set execution_state = ?,
         settled_at = clock_timestamp(),
         attention_reason = ?,
         updated_at = clock_timestamp()
     where ${authorityPredicate}
       and occ.claimed_at = ?::timestamptz
       and (
         occ.execution_state = 'claimed'
         or (
           occ.execution_state = 'attention_required'
           and occ.attention_reason = 'worker_claim_stale'
           and occ.resolved_at is null
         )
       )`,
    [state, options.attentionReason ?? null, ...authorityParams(authority), options.claimToken],
  )
}

export async function skipObsoleteScheduledJobOccurrence(
  em: EntityManager,
  authority: OccurrenceAuthority,
  attentionReason: 'schedule_missing' | 'schedule_disabled' | 'schedule_scope_changed' | 'stale_trigger_revision',
): Promise<void> {
  await getSqlExecutor(em).execute(
    `update scheduled_job_occurrences as occ
     set execution_state = 'skipped',
         settled_at = clock_timestamp(),
         attention_reason = ?,
         updated_at = clock_timestamp()
     where ${authorityPredicate}
       and occ.execution_state = 'pending'
       and not exists (
         select 1 from scheduled_jobs as schedule
         where ${liveSchedulePredicate}
       )`,
    [attentionReason, ...authorityParams(authority)],
  )
}

import type { EntityManager } from '@mikro-orm/core'

type SqlExecutor = {
  execute: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T>
}

function getSqlExecutor(em: EntityManager): SqlExecutor {
  return em.getConnection() as unknown as SqlExecutor
}

/**
 * Worker-side atomic occurrence claim gate. Returns `true` iff this worker
 * won the transition `pending -> claimed` for the occurrence.
 */
export async function claimScheduledJobOccurrence(
  em: EntityManager,
  occurrenceId: string,
): Promise<boolean> {
  const conn = getSqlExecutor(em)
  const rows = await conn.execute<Array<{ id: string }>>(
    `update scheduled_job_occurrences
     set execution_state = 'claimed',
         claimed_at = now(),
         updated_at = now()
     where id = ?
       and execution_state = 'pending'
     returning id`,
    [occurrenceId],
  )
  return rows.length > 0
}

export async function settleScheduledJobOccurrence(
  em: EntityManager,
  occurrenceId: string,
  state: 'completed' | 'failed' | 'skipped',
  options: { attentionReason?: string | null } = {},
): Promise<void> {
  const conn = getSqlExecutor(em)
  await conn.execute(
    `update scheduled_job_occurrences
     set execution_state = ?,
         settled_at = now(),
         attention_reason = coalesce(?, attention_reason),
         updated_at = now()
     where id = ?
       and execution_state in ('pending', 'claimed')`,
    [state, options.attentionReason ?? null, occurrenceId],
  )
}

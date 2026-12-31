import type { EntityManager } from '@mikro-orm/postgresql'

export type LiveProposalCountThread = { id: string; tenantId: string; organizationId: string }

/**
 * One atomic `live_proposal_count` change (spec §5.4, D-R5-AS2), floored at zero and run on the
 * caller's EntityManager so it joins the caller's transaction. It also advances `updated_at`
 * with the application clock, strictly forward, so the buyer's `/thread/events` cursor moves
 * (spec §6.2, D-AS5-2). Callers apply a delta only after their conditional update matched a row.
 */
export async function applyLiveProposalCountDelta(
  em: EntityManager,
  thread: LiveProposalCountThread,
  delta: number,
  now: Date = new Date(),
): Promise<void> {
  await em.execute(
    `UPDATE assisted_selling_threads
        SET live_proposal_count = GREATEST(live_proposal_count + ?, 0),
            updated_at = GREATEST(CAST(? AS timestamptz), updated_at + INTERVAL '1 millisecond')
      WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [delta, now.toISOString(), thread.id, thread.tenantId, thread.organizationId],
  )
}

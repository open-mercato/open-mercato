import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['search', 'progress'] }

type CancelResponse = {
  ok?: boolean
  jobsRemoved?: number
  error?: string
}

for (const type of ['fulltext', 'vector'] as const) {
  const cancelPath = type === 'vector' ? '/api/search/embeddings/reindex/cancel' : '/api/search/reindex/cancel'
  const feature = type === 'vector' ? 'search.embeddings.manage' : 'search.reindex'
  const handler = type === 'vector' ? 'api:search.embeddings.reindex.cancel' : 'api:search.reindex.cancel'
  test(`TC-SEARCH-REINDEX-CANCEL-LIFECYCLE: cancels only the matching ${type} generation and organization and records the outcome`, async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const actor = await createMultiOrgAdmin(request, { label: `search-cancel-${type}`, features: [feature] })
    const { tenantId, otherOrgId: orgAId } = actor
    let orgBId: string | null = null

    const lockAId = randomUUID()
    const lockBId = randomUUID()
    const batchAId = randomUUID()
    const batchBId = randomUUID()
    const progressAMatchingId = randomUUID()
    const progressAOtherGenId = randomUUID()
    const progressBId = randomUUID()
    const genA = `reindexing:${randomUUID()}`
    const genAStale = `reindexing:${randomUUID()}`
    const genB = `reindexing:${randomUUID()}`

    try {
      if (!orgAId) throw new Error('[internal] Missing selected organization fixture')
      orgBId = await createOrganizationFixture(request, superToken, {
        name: `QA Search Cancel OrgB ${randomUUID()}`,
        tenantId,
      })

      const beforeCancelAt = new Date()

      // Seed active generation-fenced locks and progress jobs for both organizations.
      await withClient(async (client) => {
        await client.query(
          `insert into entity_index_jobs (
             id, entity_type, tenant_id, organization_id,
             partition_index, partition_count, processed_count, total_count,
             status, started_at, heartbeat_at, finished_at
           ) values
             ($1::uuid, $2, $3::uuid, $4::uuid, null, null, 1, 10, $5, now(), now(), null),
             ($6::uuid, $2, $3::uuid, $7::uuid, null, null, 2, 10, $8, now(), now(), null),
             ($9::uuid, $2, $3::uuid, $4::uuid, 0, null, 1, 1, $5, now(), now(), now()),
             ($10::uuid, $2, $3::uuid, $7::uuid, 0, null, 2, 2, $8, now(), now(), now())`,
          [lockAId, `search:reindex:${type}`, tenantId, orgAId, genA, lockBId, orgBId, genB, batchAId, batchBId],
        )

        await client.query(
          `insert into progress_jobs (
             id, job_type, name, status, progress_percent, processed_count, total_count,
             meta, cancellable, tenant_id, organization_id, created_at, updated_at
           ) values
             ($1::uuid, $2, 'QA Reindex A (current)', 'running', 10, 1, 10, $3::jsonb, true, $4::uuid, $5::uuid, now() - interval '1 minute', now()),
             ($6::uuid, $2, 'QA Reindex A (other gen)', 'running', 0, 0, 10, $7::jsonb, true, $4::uuid, $5::uuid, now(), now()),
             ($8::uuid, $2, 'QA Reindex B', 'running', 20, 2, 10, $9::jsonb, true, $4::uuid, $10::uuid, now(), now())`,
          [
            progressAMatchingId,
            `search.reindex.${type}`,
            JSON.stringify({ source: 'search', type, reindexGeneration: genA }),
            tenantId,
            orgAId,
            progressAOtherGenId,
            JSON.stringify({ source: 'search', type, reindexGeneration: genAStale }),
            progressBId,
            JSON.stringify({ source: 'search', type, reindexGeneration: genB }),
            orgBId,
          ],
        )
      })

      const denied = await apiRequest(request, 'POST', cancelPath, {
        token: actor.token,
        headers: { Cookie: `om_selected_org=${orgBId}` },
      })
      // Vector writes report the invalid selection explicitly. Fulltext denies it at the feature-scope check.
      expect(denied.status(), 'an inaccessible organization must not fall back to the home organization')
        .toBe(type === 'vector' ? 422 : 403)
      if (type === 'vector') {
        expect(await readJsonSafe<{ code?: string }>(denied)).toMatchObject({ code: 'organization_selection_invalid' })
      }

      const cancelRes = await apiRequest(request, 'POST', cancelPath, {
        token: actor.token,
        headers: actor.selectedOrgHeaders,
      })
      expect(cancelRes.status(), `scoped ${type} cancel should return 200`).toBe(200)
      const cancelBody = await readJsonSafe<CancelResponse>(cancelRes)
      expect(cancelBody?.ok).toBe(true)
      expect(typeof cancelBody?.jobsRemoved).toBe('number')

      // Verify lock and progress state in PostgreSQL.
      const dbState = await withClient(async (client) => {
        const locks = await client.query<{ id: string; status: string; finished_at: Date | null }>(
          `select id, status, finished_at from entity_index_jobs where id in ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`,
          [lockAId, lockBId, batchAId, batchBId],
        )
        const progress = await client.query<{ id: string; status: string; cancelled_by_user_id: string | null }>(
          `select id, status, cancelled_by_user_id from progress_jobs where id in ($1::uuid, $2::uuid, $3::uuid)`,
          [progressAMatchingId, progressAOtherGenId, progressBId],
        )
        const logs = await client.query<{ handler: string; organization_id: string | null; details: { jobsRemoved?: number } | null }>(
          `select handler, organization_id, details
           from indexer_status_logs
           where source = $4
             and handler = $5
             and tenant_id = $1::uuid
             and organization_id = $2::uuid
             and occurred_at >= $3::timestamptz
           order by occurred_at desc
           limit 1`,
          [tenantId, orgAId, beforeCancelAt.toISOString(), type, handler],
        )
        return {
          locks: new Map(locks.rows.map((row) => [row.id, row])),
          progress: new Map(progress.rows.map((row) => [row.id, row])),
          latestLog: logs.rows[0] ?? null,
        }
      })

      // Org A's lock was finalized and its matching-generation progress job was marked cancelled.
      expect(dbState.locks.has(batchAId), 'the cancelled run should release its batch credits').toBe(false)
      expect(dbState.locks.has(batchBId), 'the other organization should retain its batch credits').toBe(true)
      expect(dbState.locks.get(lockAId), 'orgA lock should remain recorded').toBeDefined()
      expect(dbState.locks.get(lockAId)?.finished_at, 'orgA lock should be finalized').not.toBeNull()
      expect(dbState.progress.get(progressAMatchingId)?.status, 'orgA matching progress job should be cancelled').toBe('cancelled')

      // Org A's unrelated generation progress job was NOT touched.
      expect(dbState.progress.get(progressAOtherGenId)?.status, 'different-generation progress job must remain untouched').toBe('running')

      // Org B's lock and progress job were NOT touched.
      expect(dbState.locks.get(lockBId)?.finished_at, 'orgB lock must stay active').toBeNull()
      expect(dbState.locks.get(lockBId)?.status).toBe(genB)
      expect(dbState.progress.get(progressBId)?.status, 'orgB progress job must stay running').toBe('running')

      // Audit status log agrees with the API response.
      expect(dbState.latestLog).not.toBeNull()
      expect(dbState.latestLog?.organization_id).toBe(orgAId)
      expect(dbState.latestLog?.details?.jobsRemoved).toBe(cancelBody?.jobsRemoved)
    } finally {
      try {
        await withClient(async (client) => {
          await client.query('delete from progress_jobs where id in ($1::uuid, $2::uuid, $3::uuid)', [
            progressAMatchingId,
            progressAOtherGenId,
            progressBId,
          ])
          await client.query('delete from entity_index_jobs where id in ($1::uuid, $2::uuid, $3::uuid, $4::uuid)', [
            lockAId, lockBId, batchAId, batchBId,
          ])
          if (orgAId) {
            await client.query(
              `delete from indexer_status_logs where handler = $2 and organization_id = $1::uuid`,
              [orgAId, handler],
            )
          }
        })
      } finally {
        await actor.cleanup()
        await deleteOrganizationIfExists(request, superToken, orgBId)
      }
    }
  })
}

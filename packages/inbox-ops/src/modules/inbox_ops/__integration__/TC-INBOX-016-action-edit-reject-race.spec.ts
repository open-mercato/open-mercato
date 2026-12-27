import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fetchProposalDetail } from '@open-mercato/core/helpers/integration/inboxFixtures'

for (const firstWriter of ['edit', 'reject'] as const) {
  test(`TC-INBOX-016: concurrent edit and rejection preserve the committed payload when ${firstWriter} queues first`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(token)
    const emailId = randomUUID()
    const proposalId = randomUUID()
    const actionId = randomUUID()
    const path = `/api/inbox_ops/proposals/${proposalId}/actions/${actionId}`
    const original = { to: 'recipient@example.test', subject: 'Action race', body: 'Original' }
    const edit = () => apiRequest(request, 'PATCH', path, { token, data: { payload: { body: 'Edited' } } })
    const reject = () => apiRequest(request, 'POST', `${path}/reject`, { token })
    const scope = [organizationId, tenantId]
    await withClient(async (client) => {
      try {
        await client.query(
          `insert into inbox_emails
             (organization_id, tenant_id, id, forwarded_by_address, to_address, subject, received_at, status, created_at, updated_at)
           values ($1, $2, $3, 'sender@example.test', 'inbox@example.test', 'Action race', now(), 'processed', now(), now())`,
          [...scope, emailId],
        )
        await client.query(
          `insert into inbox_proposals
             (organization_id, tenant_id, id, inbox_email_id, summary, participants, confidence, created_at, updated_at)
           values ($1, $2, $3, $4, 'Action race', '[]', 0.95, now(), now())`,
          [...scope, proposalId, emailId],
        )
        await client.query(
          `insert into inbox_proposal_actions
             (organization_id, tenant_id, id, proposal_id, sort_order, action_type, description, payload, confidence, created_at, updated_at)
           values ($1, $2, $3, $4, 0, 'draft_reply', 'Reply', $5, 0.95, now(), now())`,
          [...scope, actionId, proposalId, original],
        )

        const pending: Array<ReturnType<typeof apiRequest>> = []
        await client.query('begin')
        try {
          const locked = await client.query<{ pid: number }>(
            'select pg_backend_pid() as pid from inbox_proposal_actions where organization_id = $1 and tenant_id = $2 and id = $3 for update',
            [...scope, actionId],
          )
          await withClient(async (observer) => {
            const countWaiters = async () => {
              const result = await observer.query<{ count: number }>(
                `with recursive waiting(pid) as (
                   select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
                   union
                   select activity.pid from pg_stat_activity activity
                   join waiting on waiting.pid = any(pg_blocking_pids(activity.pid))
                 ) select count(*)::int as count from waiting`,
                [locked.rows[0].pid],
              )
              return result.rows[0].count
            }
            pending.push(firstWriter === 'edit' ? edit() : reject())
            await expect.poll(countWaiters).toBe(1)
            pending.push(firstWriter === 'edit' ? reject() : edit())
            await expect.poll(countWaiters).toBe(2)
          })
        } finally {
          await client.query('rollback')
          await Promise.allSettled(pending)
        }
        const responses = await Promise.all(pending)
        expect(responses.map((response) => response.status())).toEqual(firstWriter === 'edit' ? [200, 200] : [200, 409])
        const saved = await fetchProposalDetail(request, token, proposalId)
        expect(saved?.status).toBe('rejected')
        expect(saved?.actions).toMatchObject([{
          id: actionId,
          status: 'rejected',
          payload: firstWriter === 'edit' ? { ...original, body: 'Edited' } : original,
        }])
      } finally {
        await client.query('delete from inbox_proposal_actions where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, actionId])
        await client.query('delete from inbox_proposals where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, proposalId])
        await client.query('delete from inbox_emails where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, emailId])
      }
    })
  })
}

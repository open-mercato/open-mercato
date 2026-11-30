import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-INBOX-011: The proposals list returns every proposal exactly once when
 * walked page by page, even when several proposals share one createdAt.
 *
 * GET /api/inbox_ops/proposals pages with limit/offset, so the sort must be
 * total: proposals tied on createdAt come back ordered by id descending.
 * Fixtures are seeded directly with one shared created_at far in the future,
 * so they fill the first pages and no extraction provider is needed.
 */

const PROPOSAL_COUNT = 6
const PAGE_SIZE = 2
const TIED_CREATED_AT = '2099-01-01T00:00:00.000Z'

type Scope = { tenantId: string; organizationId: string }

type ProposalListBody = { items?: Array<{ id?: string }>; total?: number }

async function seedTiedProposals(scope: Scope, emailId: string, proposalIds: string[]): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `insert into inbox_emails
         (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sender@example.test', 'inbox@example.test', 'TC-INBOX-011 fixture', now(), 'processed', true, $2, $3, now(), now())`,
      [emailId, scope.organizationId, scope.tenantId],
    )
    for (const [index, proposalId] of proposalIds.entries()) {
      await client.query(
        `insert into inbox_proposals
           (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
         values ($1, $2, $3, '[]'::jsonb, 0.95, 'pending', false, true, $4, $5, $6, now())`,
        [proposalId, emailId, `TC-INBOX-011 proposal ${index}`, scope.organizationId, scope.tenantId, TIED_CREATED_AT],
      )
    }
  })
}

async function deleteFixtures(emailId: string, proposalIds: string[]): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from inbox_proposals where id = any($1::uuid[])', [proposalIds])
    await client.query('delete from inbox_emails where id = $1', [emailId])
  })
}

async function walkProposalPages(request: APIRequestContext, token: string, ownIds: Set<string>): Promise<string[]> {
  const ids: string[] = []
  let pageCount = 1
  for (let page = 1; page <= pageCount; page += 1) {
    const response = await apiRequest(
      request,
      'GET',
      `/api/inbox_ops/proposals?page=${page}&pageSize=${PAGE_SIZE}`,
      { token },
    )
    expect(response.status()).toBe(200)
    const body = (await readJsonSafe<ProposalListBody>(response)) ?? {}
    expect(body.total ?? 0).toBeGreaterThanOrEqual(PROPOSAL_COUNT)
    pageCount = Math.ceil((body.total ?? 0) / PAGE_SIZE)
    for (const item of body.items ?? []) {
      if (item.id && ownIds.has(item.id)) ids.push(item.id)
    }
    if (ids.length >= PROPOSAL_COUNT) break
  }
  return ids
}

test.describe('TC-INBOX-011: proposals pagination stays stable when createdAt ties', () => {
  test('page walk returns every tied proposal exactly once in id order', async ({ request }) => {
    const token = await getAuthToken(request)
    const scope = getTokenScope(token)
    const emailId = randomUUID()
    const proposalIds = Array.from({ length: PROPOSAL_COUNT }, () => randomUUID()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))

    try {
      await seedTiedProposals(scope, emailId, proposalIds)

      const walked = await walkProposalPages(request, token, new Set(proposalIds))

      expect(walked).toHaveLength(PROPOSAL_COUNT)
      expect(new Set(walked).size).toBe(PROPOSAL_COUNT)
      expect(walked).toEqual([...proposalIds].reverse())
    } finally {
      await deleteFixtures(emailId, proposalIds)
    }
  })
})

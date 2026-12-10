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
 * Fixtures are seeded directly, so no extraction provider is needed. Older
 * proposals are inserted first, as in a tenant with history, and the tied
 * proposals get one shared created_at in the future so they fill the first
 * pages.
 */

const TIED_PROPOSAL_COUNT = 6
const OLDER_PROPOSAL_COUNT = 20
const PAGE_SIZE = 2
const DAY_MS = 86_400_000
const TIED_CREATED_AT_MS = Date.now() + 365 * DAY_MS
const OLDER_CREATED_AT_MS = TIED_CREATED_AT_MS - 30 * DAY_MS

type Scope = { tenantId: string; organizationId: string }

type ProposalListBody = { items?: Array<{ id?: string }>; total?: number }

type ProposalRow = { id: string; createdAt: string }

async function seedProposals(scope: Scope, emailId: string, rows: ProposalRow[]): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `insert into inbox_emails
         (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sender@example.test', 'inbox@example.test', 'TC-INBOX-011 fixture', now(), 'processed', true, $2, $3, now(), now())`,
      [emailId, scope.organizationId, scope.tenantId],
    )
    for (const [index, row] of rows.entries()) {
      await client.query(
        `insert into inbox_proposals
           (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
         values ($1, $2, $3, '[]'::jsonb, 0.95, 'pending', false, true, $4, $5, $6, now())`,
        [row.id, emailId, `TC-INBOX-011 proposal ${index}`, scope.organizationId, scope.tenantId, row.createdAt],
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

async function walkProposalPages(request: APIRequestContext, token: string, tiedIds: Set<string>): Promise<string[]> {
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
    expect(body.total ?? 0).toBeGreaterThanOrEqual(TIED_PROPOSAL_COUNT + OLDER_PROPOSAL_COUNT)
    pageCount = Math.ceil((body.total ?? 0) / PAGE_SIZE)
    for (const item of body.items ?? []) {
      if (item.id && tiedIds.has(item.id)) ids.push(item.id)
    }
    if (ids.length >= TIED_PROPOSAL_COUNT) break
  }
  return ids
}

test.describe('TC-INBOX-011: proposals pagination stays stable when createdAt ties', () => {
  test('page walk returns every tied proposal exactly once in id order', async ({ request }) => {
    const token = await getAuthToken(request)
    const scope = getTokenScope(token)
    const emailId = randomUUID()
    const olderIds = Array.from({ length: OLDER_PROPOSAL_COUNT }, () => randomUUID())
    const tiedIds = Array.from({ length: TIED_PROPOSAL_COUNT }, () => randomUUID()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    const rows: ProposalRow[] = [
      ...olderIds.map((id, index) => ({ id, createdAt: new Date(OLDER_CREATED_AT_MS - index * 60_000).toISOString() })),
      ...tiedIds.map((id) => ({ id, createdAt: new Date(TIED_CREATED_AT_MS).toISOString() })),
    ]

    try {
      await seedProposals(scope, emailId, rows)

      const walked = await walkProposalPages(request, token, new Set(tiedIds))

      expect(new Set(walked).size).toBe(TIED_PROPOSAL_COUNT)
      expect(walked).toEqual([...tiedIds].reverse())
    } finally {
      await deleteFixtures(emailId, rows.map((row) => row.id))
    }
  })
})

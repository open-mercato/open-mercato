import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { hashSearchToken, resolveSearchTokenWriteKeySet } from '@open-mercato/shared/lib/search/tokenKey'

function decodeScope(token: string): { tenantId: string; organizationId: string } {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as {
    tenantId?: unknown
    orgId?: unknown
  }
  if (typeof payload.tenantId !== 'string' || typeof payload.orgId !== 'string') {
    throw new Error('[internal] Integration token does not contain a tenant and organization scope')
  }
  return { tenantId: payload.tenantId, organizationId: payload.orgId }
}

test.describe('TC-INBOX-010: Proposal token search', () => {
  test('returns a scoped proposal whose summary tokens match', async ({ request }) => {
    const token = await getAuthToken(request)
    const scope = decodeScope(token)
    const emailId = randomUUID()
    const proposalId = randomUUID()
    const summary = `Searchable proposal ${Date.now()}`
    const query = summary.split(' ').at(-1)!

    try {
      await withClient(async (client) => {
        await client.query(
          `insert into inbox_emails
             (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
           values ($1, 'sender@example.test', 'inbox@example.test', 'Token search fixture', now(), 'processed', true, $2, $3, now(), now())`,
          [emailId, scope.organizationId, scope.tenantId],
        )
        await client.query(
          `insert into inbox_proposals
             (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
           values ($1, $2, $3, '[]'::jsonb, 0.95, 'pending', false, true, $4, $5, now(), now())`,
          [proposalId, emailId, summary, scope.organizationId, scope.tenantId],
        )
        const { tokens } = tokenizeText(query, resolveSearchConfig())
        const writeKeySet = await resolveSearchTokenWriteKeySet({ tenantId: scope.tenantId })
        const summaryWriteKey = isTenantDataEncryptionEnabled() ? writeKeySet.encrypted : writeKeySet.plaintext
        await client.query(
          `insert into search_token_entity_types (name) values ('inbox_ops:inbox_proposal') on conflict (name) do nothing`,
        )
        await client.query(
          `insert into search_token_fields (name) values ('summary') on conflict (name) do nothing`,
        )
        const entityTypeId = (
          await client.query<{ id: number }>(
            `select id from search_token_entity_types where name = 'inbox_ops:inbox_proposal'`,
          )
        ).rows[0].id
        const fieldId = (
          await client.query<{ id: number }>(
            `select id from search_token_fields where name = 'summary'`,
          )
        ).rows[0].id
        for (const tok of tokens) {
          const { hash, keyVersion } = hashSearchToken(tok, summaryWriteKey)
          await client.query(
            `insert into search_tokens
               (token_hash, created_at, tenant_id, organization_id, entity_id, entity_type, field, key_version)
             values ($1::bigint, now(), $2::uuid, $3::uuid, $4::uuid, $5::smallint, $6::integer, $7::smallint)`,
            [hash, scope.tenantId, scope.organizationId, proposalId, entityTypeId, fieldId, keyVersion],
          )
        }
      })

      const response = await apiRequest(
        request,
        'GET',
        `/api/inbox_ops/proposals?search=${encodeURIComponent(query)}&page=1&pageSize=10`,
        { token },
      )
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
      expect(body?.items?.some((item) => item.id === proposalId)).toBeTruthy()
    } finally {
      await withClient(async (client) => {
        await client.query('delete from search_tokens where entity_id = $1::uuid', [proposalId])
        await client.query('delete from inbox_proposals where id = $1', [proposalId])
        await client.query('delete from inbox_emails where id = $1', [emailId])
      })
    }
  })
})

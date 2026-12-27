import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = {
  dependsOnModules: ['sales', 'inbox_ops'],
}

type Scope = { tenantId: string; organizationId: string }

type InboxFixture = {
  emailId: string
  proposalId: string
  actionId: string
}

async function seedQuoteInboxAction(scope: Scope, notes: string): Promise<InboxFixture> {
  const fixture: InboxFixture = {
    emailId: randomUUID(),
    proposalId: randomUUID(),
    actionId: randomUUID(),
  }
  const payload = JSON.stringify({
    currencyCode: 'USD',
    notes,
  })
  await withClient(async (client) => {
    await client.query(
      `insert into inbox_emails
         (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, 'sender@example.test', 'inbox@example.test', 'TC-SALES-923 inbox prefill', now(), 'processed', true, $2, $3, now(), now())`,
      [fixture.emailId, scope.organizationId, scope.tenantId],
    )
    await client.query(
      `insert into inbox_proposals
         (id, inbox_email_id, summary, participants, confidence, status, possibly_incomplete, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 'TC-SALES-923 proposal', '[]'::jsonb, 0.95, 'pending', false, true, $3, $4, now(), now())`,
      [fixture.proposalId, fixture.emailId, scope.organizationId, scope.tenantId],
    )
    await client.query(
      `insert into inbox_proposal_actions
         (id, proposal_id, sort_order, action_type, description, payload, status, confidence, is_active, organization_id, tenant_id, created_at, updated_at)
       values ($1, $2, 0, 'create_quote', 'TC-SALES-923 create quote', $3::jsonb, 'pending', 0.90, true, $4, $5, now() - interval '1 hour', now() - interval '1 hour')`,
      [fixture.actionId, fixture.proposalId, payload, scope.organizationId, scope.tenantId],
    )
  })
  return fixture
}

async function cleanupInboxFixtures(fixtures: InboxFixture[]): Promise<void> {
  if (!fixtures.length) return
  await withClient(async (client) => {
    await client.query(
      'delete from action_logs where resource_kind = $1 and resource_id = any($2::text[])',
      ['inbox_ops.create_quote', fixtures.map((item) => item.actionId)],
    )
    await client.query('delete from inbox_proposal_actions where id = any($1::uuid[])', [
      fixtures.map((item) => item.actionId),
    ])
    await client.query('delete from inbox_proposals where id = any($1::uuid[])', [
      fixtures.map((item) => item.proposalId),
    ])
    await client.query('delete from inbox_emails where id = any($1::uuid[])', [
      fixtures.map((item) => item.emailId),
    ])
  })
}

test.describe('TC-SALES-923: Sales create form inbox prefill Document note', () => {
  test('opens untouched inbox prefill in source mode and submits the exact notes unchanged', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const fixtures: InboxFixture[] = []
    let quoteId: string | null = null
    const rawPrefill = 'Customer PO #923 — keep exact formatting:\n* item A\n* item B'

    try {
      const fixture = await seedQuoteInboxAction(scope, rawPrefill)
      fixtures.push(fixture)

      await login(page, 'admin')
      await page.goto(
        `/backend/sales/documents/create?kind=quote&fromInboxProposal=${fixture.proposalId}&fromInboxAction=${fixture.actionId}`,
        { waitUntil: 'domcontentloaded' },
      )

      const noteTextarea = page.getByRole('textbox', { name: 'Document note', exact: true })
      await expect(noteTextarea).toBeVisible({ timeout: 20_000 })
      await expect(noteTextarea).toHaveValue(rawPrefill)
      await expect(page.getByTestId('mdx-editor-container')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Formatted editor', exact: true })).toBeVisible()
      await expect(page.getByRole('textbox', { name: /Document number/ })).toHaveValue(/\S/, { timeout: 15_000 })

      const documentNumber = page.getByRole('textbox', { name: /Document number/ })
      await expect(documentNumber).toBeEnabled()
      await expect(documentNumber).toHaveValue(/\S/, { timeout: 20_000 })

      let postedComments: unknown = null
      const createPromise = page.waitForResponse(async (res) => {
        if (res.request().method() !== 'POST' || new URL(res.url()).pathname !== '/api/sales/quotes') {
          return false
        }
        const rawBody = res.request().postData()
        if (rawBody) {
          postedComments = (JSON.parse(rawBody) as { comments?: unknown }).comments
        }
        return true
      }, { timeout: 20_000 })

      await page.getByRole('main').getByRole('button', { name: 'Create', exact: true }).first().click()
      const createResponse = await createPromise
      expect(createResponse.status(), 'POST /api/sales/quotes').toBe(201)
      expect(postedComments, 'untouched inbox prefill submitted unchanged').toBe(rawPrefill)

      const created = (await createResponse.json().catch(() => null)) as { id?: string; quoteId?: string } | null
      quoteId = created?.id ?? created?.quoteId ?? null
      expect(quoteId).toBeTruthy()

      const getRes = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId!)}&pageSize=1`, {
        token,
      })
      expect(getRes.status()).toBe(200)
      const getBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(getRes)
      const saved = getBody?.items?.find((item) => item.id === quoteId)
      expect(saved?.comment ?? saved?.comments).toBe(rawPrefill)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId).catch(() => {})
      await cleanupInboxFixtures(fixtures).catch(() => {})
    }
  })

  test('falls back cleanly to source mode without losing unsupported Markdown prefill', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const fixtures: InboxFixture[] = []
    let quoteId: string | null = null
    const unsupportedPrefill = 'Special intake note <UnclosedJsx prop={broken'

    try {
      const fixture = await seedQuoteInboxAction(scope, unsupportedPrefill)
      fixtures.push(fixture)

      await login(page, 'admin')
      await page.goto(
        `/backend/sales/documents/create?kind=quote&fromInboxProposal=${fixture.proposalId}&fromInboxAction=${fixture.actionId}`,
        { waitUntil: 'domcontentloaded' },
      )

      const noteTextarea = page.getByRole('textbox', { name: 'Document note', exact: true })
      await expect(noteTextarea).toBeVisible({ timeout: 20_000 })
      await expect(noteTextarea).toHaveValue(unsupportedPrefill)

      // Attempt to open in the formatted editor; MDXEditor parse error triggers fallback without blanking text.
      await page.getByRole('button', { name: 'Formatted editor', exact: true }).click()
      await expect(page.getByTestId('sales-document-note-import-fallback')).toBeVisible({ timeout: 20_000 })
      await expect(noteTextarea).toBeVisible()
      await expect(noteTextarea).toHaveValue(unsupportedPrefill)

      // Staff can edit the original text in source mode and save.
      const editedValue = `${unsupportedPrefill} — reviewed`
      await noteTextarea.fill(editedValue)
      await expect(page.getByRole('textbox', { name: /Document number/ })).toHaveValue(/\S/, { timeout: 15_000 })

      const documentNumber = page.getByRole('textbox', { name: /Document number/ })
      await expect(documentNumber).toBeEnabled()
      await expect(documentNumber).toHaveValue(/\S/, { timeout: 20_000 })

      const createPromise = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/sales/quotes',
        { timeout: 20_000 },
      )
      await page.getByRole('main').getByRole('button', { name: 'Create', exact: true }).first().click()
      const createResponse = await createPromise
      expect(createResponse.status(), 'POST /api/sales/quotes').toBe(201)

      const created = (await createResponse.json().catch(() => null)) as { id?: string; quoteId?: string } | null
      quoteId = created?.id ?? created?.quoteId ?? null
      expect(quoteId).toBeTruthy()

      const getRes = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId!)}&pageSize=1`, {
        token,
      })
      expect(getRes.status()).toBe(200)
      const getBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(getRes)
      const saved = getBody?.items?.find((item) => item.id === quoteId)
      expect(saved?.comment ?? saved?.comments).toBe(editedValue)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId).catch(() => {})
      await cleanupInboxFixtures(fixtures).catch(() => {})
    }
  })
})

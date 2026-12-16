import { createHash, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { deleteCustomerUserFixture } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'data_exit', 'customer_accounts'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES'],
}

/**
 * TC-CHKT-12644: erasing a portal customer (`customer_accounts:user`) through the Data Exit
 * erasure routes also anonymizes that customer's checkout sessions (PR #12644,
 * `checkout.sessions` privacy class in `checkout/lib/privacy.ts`).
 *
 * No HTTP route starts a checkout session yet (the `checkout.session.create` command has no
 * caller), so the two session rows are seeded with SQL. The session of the erased customer
 * carries a different email than the account, so it can only match through `customer_user_id`.
 * A second session belonging to another portal customer must stay untouched.
 *
 * Checkout transactions are declared for `customers:person` subjects only
 * (`checkout.transactions` in `checkout/privacy.ts`), so a portal-user erasure does not reach them.
 */

type PreviewResponse = {
  canApply: boolean
  planHash: string
  confirmationPhrase: string
  classes: Array<{
    classId: string
    anonymized: number
    tableBreakdown: Array<{ table: string; action: string; count: number }>
  }>
}

type SessionRow = {
  id: string
  email: string | null
  phone: string | null
  customer_user_id: string | null
  shipping_address: unknown
  billing_address: unknown
  consent_flags: unknown
  terms_accepted_at: Date | null
}

async function insertSession(input: {
  tenantId: string
  organizationId: string
  customerUserId: string
  email: string
}): Promise<string> {
  const id = randomUUID()
  await withClient((client) =>
    client.query(
      `insert into checkout_sessions
         (id, organization_id, tenant_id, token_hash, cart_id, channel, status, step, currency_code, locale,
          email, phone, customer_user_id, shipping_address, billing_address, consent_flags, terms_accepted_at,
          completed_at, expires_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'storefront', 'completed', 'review', 'USD', 'en',
               $6, '+48 600 100 200', $7, $8::jsonb, $8::jsonb, '{"marketing": true}'::jsonb, now(),
               now(), now() + interval '1 day', now(), now())`,
      [
        id,
        input.organizationId,
        input.tenantId,
        createHash('sha256').update(randomUUID()).digest('hex'),
        randomUUID(),
        input.email,
        input.customerUserId,
        JSON.stringify({ line1: 'Testowa 1', city: 'Warszawa', postalCode: '00-001', country: 'PL' }),
      ],
    ),
  )
  return id
}

async function readSession(id: string): Promise<SessionRow | undefined> {
  return withClient(async (client) => {
    const result = await client.query<SessionRow>(
      `select id, email, phone, customer_user_id, shipping_address, billing_address, consent_flags, terms_accepted_at
         from checkout_sessions where id = $1`,
      [id],
    )
    return result.rows[0]
  })
}

test.describe('TC-CHKT-12644: portal customer erasure anonymizes the customer checkout sessions', () => {
  test.describe.configure({ timeout: 120_000 })

  test('erasing a customer_accounts:user subject clears only that customer session PII', async ({ request }) => {
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superToken)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `chkt.erase.${suffix}@example.com`
    const otherEmail = `chkt.keep.${suffix}@example.com`
    let orgId: string | null = null
    let runId: string | null = null
    const sessionIds: string[] = []
    const portalUserIds: string[] = []

    try {
      orgId = await createOrganizationFixture(request, superToken, { name: `QA CHKT-12644 ${suffix}`, tenantId })
      const scopedOrgId = orgId

      for (const [address, label] of [[email, 'Erase'], [otherEmail, 'Keep']] as const) {
        const portalRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
          token: superToken,
          selectedOrgId: scopedOrgId,
          data: { email: address, password: `Aa1!${suffix}`, displayName: `${label} Buyer ${suffix}` },
        })
        expect(portalRes.status(), `create portal user ${label}`).toBe(201)
        portalUserIds.push(expectId((await readJsonSafe<{ user?: { id?: string } }>(portalRes))?.user?.id, 'portal user id'))
      }
      const [erasedUserId, keptUserId] = portalUserIds

      const erasedSessionId = await insertSession({
        tenantId,
        organizationId: scopedOrgId,
        customerUserId: erasedUserId,
        email: `chkt.checkout-alias.${suffix}@example.com`,
      })
      sessionIds.push(erasedSessionId)
      const keptSessionId = await insertSession({
        tenantId,
        organizationId: scopedOrgId,
        customerUserId: keptUserId,
        email: otherEmail,
      })
      sessionIds.push(keptSessionId)

      const target = {
        subjects: [{ kind: 'customer_accounts:user', id: erasedUserId }],
        verifiedIdentifiers: [{ kind: 'email', value: email }],
      }
      const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: { organizationId: scopedOrgId, mode: 'anonymize', target },
      })
      expect(previewRes.status(), 'erasure preview').toBe(200)
      const preview = await readJsonSafe<PreviewResponse>(previewRes)
      expect(preview?.canApply, JSON.stringify(preview?.classes)).toBe(true)
      expect(preview?.classes).toContainEqual(
        expect.objectContaining({
          classId: 'checkout.sessions',
          anonymized: 1,
          tableBreakdown: [expect.objectContaining({ table: 'checkout_sessions', action: 'anonymize', count: 1 })],
        }),
      )

      const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
        token: superToken,
        data: {
          organizationId: scopedOrgId,
          mode: 'anonymize',
          target,
          planHash: preview!.planHash,
          confirmationText: preview!.confirmationPhrase,
          reasonCode: 'dsr_art17_request',
          ticketRef: `DSR-${suffix}`,
        },
      })
      expect(submitRes.status(), 'erasure submit').toBe(202)
      runId = (await readJsonSafe<{ runId: string }>(submitRes))!.runId

      await drainIntegrationQueue('data-exit-run')
      const detailRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, { token: superToken })
      expect(detailRes.status()).toBe(200)
      expect((await readJsonSafe<{ run?: { status?: string } }>(detailRes))?.run?.status).toBe('completed')

      const erased = await readSession(erasedSessionId)
      expect(erased, 'erased session row is retained').toBeTruthy()
      expect(erased).toMatchObject({
        email: null,
        phone: null,
        customer_user_id: null,
        shipping_address: null,
        billing_address: null,
        consent_flags: null,
        terms_accepted_at: null,
      })

      const kept = await readSession(keptSessionId)
      expect(kept?.customer_user_id, 'another customer session keeps its owner').toBe(keptUserId)
      expect(kept?.email, 'another customer session keeps its email').toBeTruthy()
      expect(kept?.shipping_address, 'another customer session keeps its address').not.toBeNull()

      const rerunPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: { organizationId: scopedOrgId, mode: 'anonymize', target },
      })
      expect(rerunPreviewRes.status()).toBe(200)
      const rerunPreview = await readJsonSafe<PreviewResponse>(rerunPreviewRes)
      const sessionsClass = rerunPreview?.classes.find((entry) => entry.classId === 'checkout.sessions')
      expect(sessionsClass?.anonymized ?? 0, 'nothing left to anonymize after the run').toBe(0)
    } finally {
      await withClient(async (client) => {
        if (sessionIds.length > 0) {
          await client.query('delete from checkout_sessions where id = any($1::uuid[])', [sessionIds])
        }
        if (runId) {
          await client.query('delete from data_exit_run_items where run_id = $1', [runId])
          await client.query('delete from data_exit_runs where id = $1', [runId])
        }
      }).catch(() => undefined)
      for (const portalUserId of portalUserIds) {
        await deleteCustomerUserFixture(request, superToken, portalUserId)
      }
      await deleteOrganizationIfExists(request, superToken, orgId)
    }
  })
})

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  customerTestPassword,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  uniqueSuffix,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import { hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'

/**
 * TC-PRIVACY-CACC-EMAIL-001: GDPR Art. 16 / WP12 staff portal sign-in email correction.
 *
 * Source: .ai/specs/GDPR/2026-11-16-privacy-coverage.md (Phase 7 / Integration Coverage)
 *
 * Covers:
 * - Detail page UI action ("Change sign-in email"), focus restoration on dismissal, 409 taken-address inline feedback,
 *   and Cmd/Ctrl+Enter submission via POST /api/customer_accounts/admin/users/[id]/change-email.
 * - Session revocation, invalidation of pre-existing unused reset & magic-link tokens,
 *   old-email login refusal, new-email login refusal until verification link is redeemed,
 *   and successful login with the original password after browser verification.
 * - Dual email delivery: verification link to new address, no-link notice to old address
 *   without disclosing the new email or token.
 * - Preservation of account identity, CRM links, roles, fixture sales order, and fixture cart.
 * - Audit log entry and customer_accounts.user.email_changed event payload omitting all addresses.
 * - Security/control cases: 401 unauthenticated, 403 insufficient permissions, 400 unchanged address,
 *   404 cross-organization user, 409 cross-organization same-tenant taken address, 409 anonymized user,
 *   and sibling control user session isolation.
 */

type CapturedEmail = {
  to?: string
  subject?: string
  links?: string[]
  text?: string
}

const BASE_URL = process.env.BASE_URL?.trim() || null

function resolveUrl(path: string): string {
  return BASE_URL ? `${BASE_URL}${path}` : path
}

async function readCapturedEmails(): Promise<CapturedEmail[]> {
  const candidates = [
    process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim(),
    join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl'),
    join(tmpdir(), 'open-mercato-email-capture.jsonl'),
  ].filter((value): value is string => Boolean(value))

  for (const capturePath of candidates) {
    try {
      const raw = await readFile(capturePath, 'utf8')
      const lines = raw.split('\n').filter(Boolean)
      if (lines.length > 0) {
        return lines.map((line) => JSON.parse(line) as CapturedEmail)
      }
    } catch {
      continue
    }
  }
  return []
}

async function waitForCapturedEmail(
  predicate: (entry: CapturedEmail) => boolean,
  description: string,
): Promise<CapturedEmail> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const entries = await readCapturedEmails()
    const match = entries.filter(predicate).at(-1)
    if (match) return match
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`[internal] timed out waiting for captured email: ${description}`)
}

async function cleanupFixtureUsers(userIds: Array<string | null>): Promise<void> {
  const ids = userIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from customer_user_sessions where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_email_verifications where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_password_resets where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_roles where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_acls where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_users where id = any($1::uuid[])', [ids])
  })
}

async function deleteCustomerUserInOrganization(
  request: APIRequestContext,
  superadminToken: string,
  tenantId: string,
  organizationId: string,
  userId: string,
): Promise<void> {
  await request.fetch(resolveUrl(`/api/customer_accounts/admin/users/${userId}`), {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${superadminToken}`,
      Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
    },
  }).catch(() => undefined)
}

test.describe('TC-PRIVACY-CACC-EMAIL-001: staff portal sign-in email correction', () => {
  test('detail-page UI updates email, revokes sessions/tokens, requires verification, preserves order/cart, and keeps audit address-free', async ({ page, request }) => {
    test.slow()
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    expectId(tenantId, 'admin token should carry tenantId')
    expectId(organizationId, 'admin token should carry organizationId')

    let roleId: string | null = null
    let companyId: string | null = null
    let personId: string | null = null
    let targetUserId: string | null = null
    let takenUserId: string | null = null
    let orderId: string | null = null
    let cartId: string | null = null

    try {
      const role = await createCustomerRoleFixture(request, adminToken, {
        features: ['portal.profile.view', 'portal.orders.view'],
      })
      roleId = role.id

      companyId = await createCustomerCompanyFixture(request, adminToken, `GDPR Email Co ${suffix}`)
      const oldEmail = `qa-privacy-email-old-${suffix}@test.local`
      const newEmail = `qa-privacy-email-new-${suffix}@test.local`
      const takenEmail = `qa-privacy-email-taken-${suffix}@test.local`

      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Email',
        lastName: `Rectify${suffix}`,
        displayName: `Email Rectify ${suffix}`,
        primaryEmail: oldEmail,
        companyEntityId: companyId,
      })

      const targetUser = await createCustomerUserFixture(request, adminToken, {
        email: oldEmail,
        displayName: `Portal Rectify ${suffix}`,
        roleIds: [role.id],
        customerEntityId: companyId,
      })
      targetUserId = targetUser.id

      // Link CRM person to portal user.
      const linkPersonRes = await apiRequest(request, 'PUT', `/api/customer_accounts/admin/users/${targetUser.id}`, {
        token: adminToken,
        data: { personEntityId: personId, customerEntityId: companyId },
      })
      expect(linkPersonRes.status(), 'linking person to portal user should succeed').toBe(200)

      const takenUser = await createCustomerUserFixture(request, adminToken, {
        email: takenEmail,
        displayName: `Portal Control ${suffix}`,
        roleIds: [role.id],
      })
      takenUserId = takenUser.id

      // Create fixture sales order linked to the customer person.
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: {
          currencyCode: 'USD',
          customerEntityId: personId,
          lines: [
            {
              currencyCode: 'USD',
              quantity: 1,
              name: `GDPR Email Order Line ${suffix}`,
              unitPriceNet: 25,
              unitPriceGross: 25,
            },
          ],
        },
      })
      expect(orderRes.ok(), `creating fixture order should succeed (status ${orderRes.status()})`).toBeTruthy()
      const orderBody = await readJsonSafe<{ id?: string; orderId?: string }>(orderRes)
      orderId = expectId(orderBody?.id ?? orderBody?.orderId, 'order creation should return order id')

      // Create fixture cart owned by the portal user.
      cartId = randomUUID()
      await withClient(async (client) => {
        await client.query(
          `insert into carts (
             id, organization_id, tenant_id, token_hash, channel, kind, status,
             currency_code, locale, customer_id, customer_user_id, customer_group_ids,
             tax_mode, buyer_digest, totals, totals_computed_at, last_activity_at,
             expires_at, created_at, updated_at
           ) values (
             $1, $2, $3, $4, 'portal', 'basket', 'active',
             'USD', 'en', $5, $6, '[]'::jsonb,
             'net', $7, '{}'::jsonb, now(), now(),
             now() + interval '7 days', now(), now()
           )`,
          [
            cartId,
            organizationId,
            tenantId,
            hashToken(`qa-cart-token-${suffix}`),
            personId,
            targetUser.id,
            `qa-buyer-digest-${suffix}`,
          ],
        )
      })

      // Sign in both target user and sibling control user.
      const targetSession = await portalLogin(request, {
        email: oldEmail,
        password: targetUser.password,
        tenantId,
      })
      const controlSession = await portalLogin(request, {
        email: takenEmail,
        password: takenUser.password,
        tenantId,
      })

      expect(
        (await request.get('/api/customer_accounts/portal/profile', { headers: portalCookieHeaders(targetSession) })).status(),
        'target portal session should work before email change',
      ).toBe(200)

      // Seed pre-existing unused password-reset token and magic-link token for targetUser.
      const resetLinkRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${targetUser.id}/send-reset-link`,
        { token: adminToken },
      )
      expect(resetLinkRes.status(), 'creating fixture password reset link should succeed').toBe(200)
      const resetLinkBody = await readJsonSafe<{ resetLink?: string }>(resetLinkRes)
      const oldResetToken = new URL(resetLinkBody!.resetLink!, 'http://localhost').searchParams.get('token')
      expect(oldResetToken, 'resetLink should carry raw reset token').toBeTruthy()

      const oldMagicToken = `qa-magic-${suffix}-${randomUUID()}`
      await withClient(async (client) => {
        await client.query(
          `insert into customer_user_email_verifications (id, user_id, token, purpose, expires_at, created_at)
           values ($1, $2, $3, 'magic_link', now() + interval '15 minutes', now())`,
          [randomUUID(), targetUser.id, hashToken(oldMagicToken)],
        )
      })

      // Open staff detail page and change email through the UI dialog.
      await setAuthSessionCookies(page, adminToken)
      await acknowledgeGlobalNotices(page)
      await page.goto(`/backend/customer_accounts/users/${targetUser.id}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(oldEmail).first()).toBeVisible({ timeout: 20_000 })

      const openDialogBtn = page.getByRole('button', { name: 'Change sign-in email' })
      await expect(openDialogBtn).toBeVisible()

      await openDialogBtn.press('Enter')
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await dialog.getByLabel('New email address').press('Escape')
      await expect(dialog).toBeHidden()
      await expect(openDialogBtn).toBeFocused()

      await openDialogBtn.press('Enter')
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(openDialogBtn).toBeFocused()

      // Reopen dialog, try a taken address -> 409 customer_accounts.email_taken, dialog stays open.
      await openDialogBtn.click()
      await expect(dialog).toBeVisible()
      const emailInput = dialog.getByLabel('New email address')
      await emailInput.fill(takenEmail)
      const takenResponsePromise = page.waitForResponse(
        (res) => res.url().includes(`/api/customer_accounts/admin/users/${targetUser.id}/change-email`) && res.request().method() === 'POST',
      )
      await dialog.getByRole('button', { name: 'Change sign-in email' }).click()
      const takenResponse = await takenResponsePromise
      expect(takenResponse.status(), 'taken email in dialog must return 409').toBe(409)
      expect(await takenResponse.json()).toMatchObject({ ok: false, code: 'customer_accounts.email_taken' })
      await expect(dialog.getByRole('alert')).toBeVisible()
      await expect(dialog).toBeVisible()

      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(openDialogBtn).toBeFocused()

      await openDialogBtn.press('Enter')
      // Enter the new email and submit via Control+Enter.
      await emailInput.fill(newEmail)
      const successResponsePromise = page.waitForResponse(
        (res) => res.url().includes(`/api/customer_accounts/admin/users/${targetUser.id}/change-email`) && res.request().method() === 'POST',
      )
      await emailInput.press('Control+Enter')
      const successResponse = await successResponsePromise
      expect(successResponse.status(), 'valid email change must return 200').toBe(200)
      expect(await successResponse.json()).toMatchObject({
        ok: true,
        email: newEmail,
        emailVerifiedAt: null,
      })
      await expect(dialog).toBeHidden()

      // Detail page reflects updated email, unverified status, and cleared sessions immediately.
      await expect(page.getByText(newEmail).first()).toBeVisible()
      await expect(page.getByText('No active sessions')).toBeVisible()

      // 1. Old portal session stops working; sibling control user session stays valid.
      expect(
        (await request.get('/api/customer_accounts/portal/profile', { headers: portalCookieHeaders(targetSession) })).status(),
        'old target portal session must be rejected with 401',
      ).toBe(401)
      expect(
        (await request.get('/api/customer_accounts/portal/profile', { headers: portalCookieHeaders(controlSession) })).status(),
        'control user portal session must remain valid',
      ).toBe(200)

      // 2. Pre-existing unused password-reset and magic-link tokens are revoked/deleted.
      const oldResetRes = await request.post('/api/customer_accounts/password/reset-confirm', {
        data: { token: oldResetToken, password: customerTestPassword() },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(oldResetRes.status(), 'pre-existing password reset token must be rejected').toBe(400)

      const oldMagicRes = await request.post('/api/customer_accounts/magic-link/verify', {
        data: { token: oldMagicToken },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(oldMagicRes.status(), 'pre-existing magic link token must be rejected').toBe(400)

      // 3. Login with old address fails; login with new address is refused until verified.
      const oldLoginRes = await request.post('/api/customer_accounts/login', {
        data: { email: oldEmail, password: targetUser.password, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(oldLoginRes.status(), 'login with old email must fail').toBe(401)

      const unverifiedNewLoginRes = await request.post('/api/customer_accounts/login', {
        data: { email: newEmail, password: targetUser.password, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(unverifiedNewLoginRes.status(), 'login with unverified new email must be refused').toBe(401)

      // 4. Verify captured emails: verification link to new email, no-link notice to old email.
      const verifyEmailEntry = await waitForCapturedEmail(
        (entry) => entry.to?.toLowerCase() === newEmail.toLowerCase()
          && (entry.links ?? []).some((link) => link.includes('/verify?token=')),
        `verification email to ${newEmail}`,
      )
      const verifyLink = (verifyEmailEntry.links ?? []).find((link) => link.includes('/verify?token='))
      expect(verifyLink, 'verification email must include /verify?token= link').toBeTruthy()
      const verificationUrl = new URL(verifyLink!)
      expect(verificationUrl.searchParams.get('mode')).toBe('email-change')
      const verifyToken = verificationUrl.searchParams.get('token')
      expect(verifyToken, 'verification link must include token query parameter').toBeTruthy()

      const noticeEmailEntry = await waitForCapturedEmail(
        (entry) => entry.to?.toLowerCase() === oldEmail.toLowerCase(),
        `notice email to ${oldEmail}`,
      )
      expect(noticeEmailEntry.links ?? [], 'notice to old email must contain NO links').toEqual([])
      expect(noticeEmailEntry.text ?? '', 'notice to old email must not disclose the new email').not.toContain(newEmail)
      expect(noticeEmailEntry.text ?? '', 'notice to old email must not disclose the verification token').not.toContain(verifyToken!)

      // 5. Verify audit log entry exists (via decrypted audit_logs API + raw DB row) and holds NO email addresses or tokens.
      const auditApiRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(targetUser.id)}&limit=20`,
        { token: adminToken },
      )
      expect(auditApiRes.status(), 'audit_logs actions API should return 200').toBe(200)
      const auditApiBody = await readJsonSafe<{
        items?: Array<{
          commandId?: string
          resourceKind?: string
          resourceId?: string
          commandPayload?: unknown
          snapshotBefore?: unknown
          snapshotAfter?: unknown
          changes?: unknown
          context?: unknown
        }>
      }>(auditApiRes)
      const changeEmailAuditEntries = (auditApiBody?.items ?? []).filter(
        (entry) => entry.commandId === 'customer_accounts.user.change_email' && entry.resourceId === targetUser.id,
      )
      expect(changeEmailAuditEntries.length, 'audit log must record customer_accounts.user.change_email').toBeGreaterThanOrEqual(1)
      const serializedAuditApi = JSON.stringify(changeEmailAuditEntries)
      expect(serializedAuditApi, 'decrypted audit log must not expose old email').not.toContain(oldEmail)
      expect(serializedAuditApi, 'decrypted audit log must not expose new email').not.toContain(newEmail)
      expect(serializedAuditApi, 'decrypted audit log must not expose verification token').not.toContain(verifyToken!)

      const rawAuditRows = await withClient(async (client) => {
        const res = await client.query<{
          id: string
          resource_id: string
          command_payload: unknown
          snapshot_before: unknown
          snapshot_after: unknown
          changes_json: unknown
          context_json: unknown
        }>(
          `select id, resource_id, command_payload, snapshot_before, snapshot_after, changes_json, context_json
           from action_logs
           where tenant_id = $1 and resource_id = $2`,
          [tenantId, targetUser.id],
        )
        return res.rows
      })
      expect(rawAuditRows.length, 'raw action_logs must persist row for target user').toBeGreaterThanOrEqual(1)
      const serializedRawAudit = JSON.stringify(rawAuditRows)
      expect(serializedRawAudit, 'raw audit row must not expose old email').not.toContain(oldEmail)
      expect(serializedRawAudit, 'raw audit row must not expose new email').not.toContain(newEmail)
      expect(serializedRawAudit, 'raw audit row must not expose verification token').not.toContain(verifyToken!)

      const portalPage = await page.context().newPage()
      try {
        await portalPage.goto(verificationUrl.pathname + verificationUrl.search)
        const verifyButton = portalPage.getByRole('button', { name: 'Verify email address', exact: true })
        await expect(verifyButton).toBeVisible()
        await expect(portalPage.locator('input[type="password"]')).toHaveCount(0)

        const verificationResponse = portalPage.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/customer_accounts/email/verify'
          && response.request().method() === 'POST',
        )
        await verifyButton.click()
        const response = await verificationResponse
        expect(Object.keys(response.request().postDataJSON())).toEqual(['token'])
        expect(response.status()).toBe(200)
      } finally {
        await portalPage.close()
      }

      const newSession = await portalLogin(request, {
        email: newEmail,
        password: targetUser.password,
        tenantId,
      })
      const profileAfterRes = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(newSession),
      })
      expect(profileAfterRes.status(), 'new portal session should authenticate after verification').toBe(200)
      const profileAfterBody = await readJsonSafe<{ user?: { id?: string; email?: string } }>(profileAfterRes)
      expect(profileAfterBody?.user?.id).toBe(targetUser.id)
      expect(profileAfterBody?.user?.email?.toLowerCase()).toBe(newEmail.toLowerCase())

      // 7. Existing account relationships, order, and cart are preserved on the same account.
      const adminDetailAfter = await apiRequest(
        request,
        'GET',
        `/api/customer_accounts/admin/users/${targetUser.id}`,
        { token: adminToken },
      )
      expect(adminDetailAfter.status()).toBe(200)
      const detailBody = await readJsonSafe<{
        id?: string
        email?: string
        emailVerifiedAt?: string | null
        personEntityId?: string | null
        customerEntityId?: string | null
        roles?: Array<{ id: string }>
      }>(adminDetailAfter)
      expect(detailBody?.id).toBe(targetUser.id)
      expect(detailBody?.email).toBe(newEmail)
      expect(detailBody?.emailVerifiedAt).toBeTruthy()
      expect(detailBody?.personEntityId).toBe(personId)
      expect(detailBody?.customerEntityId).toBe(companyId)
      expect((detailBody?.roles ?? []).map((r) => r.id)).toContain(role.id)

      const ownershipRows = await withClient(async (client) => {
        const [orderRow, cartRow] = await Promise.all([
          client.query<{ id: string; customer_entity_id: string | null }>(
            'select id, customer_entity_id from sales_orders where id = $1 and tenant_id = $2',
            [orderId, tenantId],
          ),
          client.query<{ id: string; customer_user_id: string | null; customer_id: string | null }>(
            'select id, customer_user_id, customer_id from carts where id = $1 and tenant_id = $2',
            [cartId, tenantId],
          ),
        ])
        return { order: orderRow.rows[0] ?? null, cart: cartRow.rows[0] ?? null }
      })
      expect(ownershipRows.order, 'fixture sales order must still exist and belong to the linked person').toEqual({
        id: orderId,
        customer_entity_id: personId,
      })
      expect(ownershipRows.cart, 'fixture cart must still exist and belong to the same portal user').toEqual({
        id: cartId,
        customer_user_id: targetUser.id,
        customer_id: personId,
      })
    } finally {
      if (cartId) {
        await withClient(async (client) => {
          await client.query('delete from carts where id = $1', [cartId])
        }).catch(() => undefined)
      }
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await deleteCustomerUserFixture(request, adminToken, targetUserId)
      await deleteCustomerUserFixture(request, adminToken, takenUserId)
      await cleanupFixtureUsers([targetUserId, takenUserId])
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteCustomerCompanyFixture(request, adminToken, companyId)
      await deleteCustomerRoleFixture(request, adminToken, roleId)
    }
  })

  test('enforces auth, RBAC, unchanged/anonymized checks, cross-org isolation, tenant-wide uniqueness, and address-free event payload', async ({ request }) => {
    test.slow()
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const employeeToken = await getAuthToken(request, 'employee')
    const { tenantId } = getTokenContext(adminToken)
    expectId(tenantId, 'admin token should carry tenantId')

    let homeUserId: string | null = null
    let anonymizedUserId: string | null = null
    let otherOrgId: string | null = null
    let otherOrgUserId: string | null = null
    let eventUserId: string | null = null

    try {
      const homeUser = await createCustomerUserFixture(request, adminToken, {
        email: `qa-privacy-sec-home-${suffix}@test.local`,
        displayName: `Sec Home ${suffix}`,
      })
      homeUserId = homeUser.id

      const anonUser = await createCustomerUserFixture(request, adminToken, {
        email: `qa-privacy-sec-anon-${suffix}@test.local`,
        displayName: `Sec Anon ${suffix}`,
      })
      anonymizedUserId = anonUser.id

      otherOrgId = await createOrganizationFixture(request, adminToken, {
        name: `QA Privacy Email Other Org ${suffix}`,
      })
      const otherOrgEmail = `qa-privacy-sec-other-org-${suffix}@test.local`
      const otherOrgCreateRes = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users', {
        token: adminToken,
        data: {
          email: otherOrgEmail,
          password: customerTestPassword(),
          displayName: `Sec Other Org ${suffix}`,
          organizationId: otherOrgId,
        },
      })
      expect(otherOrgCreateRes.status(), 'creating user in sibling org should succeed').toBe(201)
      otherOrgUserId = expectId(
        (await readJsonSafe<{ user?: { id?: string } }>(otherOrgCreateRes))?.user?.id,
        'other org user creation should return user.id',
      )

      // 401 when unauthenticated.
      const unauthRes = await request.post(`/api/customer_accounts/admin/users/${homeUser.id}/change-email`, {
        data: { email: `unauth-${suffix}@test.local` },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(unauthRes.status(), 'unauthenticated request must return 401').toBe(401)

      // 403 when staff lacks customer_accounts.manage.
      const forbiddenRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${homeUser.id}/change-email`,
        { token: employeeToken, data: { email: `forbid-${suffix}@test.local` } },
      )
      expect(forbiddenRes.status(), 'staff without customer_accounts.manage must return 403').toBe(403)

      // 400 when address does not change (case-insensitive).
      const unchangedRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${homeUser.id}/change-email`,
        { token: adminToken, data: { email: homeUser.email.toUpperCase() } },
      )
      expect(unchangedRes.status(), 'unchanged email must return 400').toBe(400)

      // 404 when targeting a user in another organization of the same tenant.
      const crossOrgTargetRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${otherOrgUserId}/change-email`,
        { token: adminToken, data: { email: `cross-org-${suffix}@test.local` } },
      )
      expect(crossOrgTargetRes.status(), 'user in another organization must return 404').toBe(404)

      // 409 customer_accounts.email_taken when email belongs to a live user in ANOTHER org of the SAME tenant.
      const tenantTakenRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${homeUser.id}/change-email`,
        { token: adminToken, data: { email: otherOrgEmail } },
      )
      expect(tenantTakenRes.status(), 'email taken in another org of the same tenant must return 409').toBe(409)
      expect(await tenantTakenRes.json()).toMatchObject({
        ok: false,
        code: 'customer_accounts.email_taken',
      })

      // 409 customer_accounts.user_anonymized when anonymized_at is set.
      const deleteAnonRes = await apiRequest(
        request,
        'DELETE',
        `/api/customer_accounts/admin/users/${anonUser.id}`,
        { token: adminToken },
      )
      expect(deleteAnonRes.status()).toBe(200)
      const anonymizedRes = await apiRequest(
        request,
        'POST',
        `/api/customer_accounts/admin/users/${anonUser.id}/change-email`,
        { token: adminToken, data: { email: `after-anon-${suffix}@test.local` } },
      )
      expect(anonymizedRes.status(), 'anonymized user must return 409').toBe(409)
      expect(await anonymizedRes.json()).toMatchObject({
        ok: false,
        code: 'customer_accounts.user_anonymized',
      })

      // Verify live emitted customer_accounts.user.email_changed event payload contains NO email addresses.
      const eventOldEmail = `qa-privacy-evt-old-${suffix}@test.local`
      const eventNewEmail = `qa-privacy-evt-new-${suffix}@test.local`
      const eventUser = await createCustomerUserFixture(request, adminToken, {
        email: eventOldEmail,
        displayName: `Evt User ${suffix}`,
      })
      eventUserId = eventUser.id

      const capturedPayloads: Array<Record<string, unknown>> = []
      await withNextRuntime(async () => {
        const { bootstrapFromAppRoot } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        )
        await bootstrapFromAppRoot(resolveAppRoot())
        const [route, busMod] = await Promise.all([
          importFromAppRuntime<typeof import('../api/admin/users/[id]/change-email')>(
            '@open-mercato/core/modules/customer_accounts/api/admin/users/[id]/change-email',
          ),
          importFromAppRuntime<typeof import('@open-mercato/events/bus')>('@open-mercato/events/bus'),
        ])
        const stopTap = busMod.registerGlobalEventTap((event, payload) => {
          if (event === 'customer_accounts.user.email_changed') {
            capturedPayloads.push((payload ?? {}) as Record<string, unknown>)
          }
        })
        try {
          const directReq = new Request(
            `http://localhost:3000/api/customer_accounts/admin/users/${eventUser.id}/change-email`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${adminToken}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ email: eventNewEmail }),
            },
          )
          const directRes = await route.POST(directReq, { params: { id: eventUser.id } })
          expect(directRes.status, 'direct runtime route invocation should succeed').toBe(200)
        } finally {
          stopTap()
        }
      })

      const matchingPayload = capturedPayloads.find((payload) => payload.id === eventUser.id)
      expect(matchingPayload, 'customer_accounts.user.email_changed event must be emitted').toBeDefined()
      expect(Object.keys(matchingPayload!).sort()).toEqual(['id', 'organizationId', 'tenantId'])
      const serializedPayload = JSON.stringify(matchingPayload)
      expect(serializedPayload, 'event payload must not contain old email').not.toContain(eventOldEmail)
      expect(serializedPayload, 'event payload must not contain new email').not.toContain(eventNewEmail)
    } finally {
      if (otherOrgUserId && otherOrgId) {
        await deleteCustomerUserInOrganization(request, superadminToken, tenantId, otherOrgId, otherOrgUserId)
      }
      await deleteCustomerUserFixture(request, adminToken, homeUserId)
      await deleteCustomerUserFixture(request, adminToken, eventUserId)
      await cleanupFixtureUsers([homeUserId, anonymizedUserId, otherOrgUserId, eventUserId])
      await deleteOrganizationIfExists(request, adminToken, otherOrgId)
    }
  })
})

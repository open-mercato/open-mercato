import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteAttachmentIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/attachmentsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  readClaim,
  submitAndExpect,
  transitionAndExpect,
  transitionClaim,
} from './helpers'
import plDict from '../i18n/pl.json' with { type: 'json' }

const portalBase = '/api/warranty_claims/portal'

for (const role of ['viewer', 'restricted', 'buyer'] as const) {
  test(`TC-WC-9110: ${role} portal permissions cover every warranty endpoint`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(token)
    const companyId = await createCustomerCompanyFixture(request, token)
    let roleId: string | null = null
    let userId: string | null = null
    const claimIds: string[] = []
    try {
      const features = role === 'restricted' ? ['portal.account.manage'] : [
        'portal.account.manage', 'portal.orders.view', 'portal.warranty_claims.view',
        ...(role === 'buyer' ? ['portal.warranty_claims.manage'] : []),
      ]
      roleId = (await createCustomerRoleFixture(request, token, { features })).id
      const user = await createCustomerUserFixture(request, token, { customerEntityId: companyId, roleIds: [roleId] })
      userId = user.id
      const headers = portalCookieHeaders(await portalLogin(request, { ...user, tenantId }))
      const claim = await createClaimFixture(request, token, {
        claimType: 'warranty', customerId: companyId, reasonCode: 'defective',
        lines: [{ lineNo: 1, faultDescription: 'Issue 9110 authorization fixture', qtyClaimed: 1 }],
      })
      const claimId = claim.id!
      claimIds.push(claimId)
      const readPaths = [
        '/claims', `/claims/${claimId}`, `/events?claimId=${claimId}`,
        `/attachments?claimId=${claimId}`, '/options', '/troubleshooting', '/orders',
      ]
      for (const path of readPaths) {
        expect((await request.get(`${portalBase}${path}`, { headers })).status(), `${role} GET ${path}`).toBe(role === 'restricted' ? 403 : 200)
      }
      const orderLines = await request.get(`${portalBase}/orders/lines?orderId=${randomUUID()}`, { headers })
      expect(orderLines.status()).toBe(role === 'restricted' ? 403 : 404)
      const attachmentId = randomUUID()
      const writes = [
        { method: 'POST', path: '/claims', data: {} },
        { method: 'POST', path: `/claims/${claimId}/submit`, data: {} },
        { method: 'POST', path: `/claims/${claimId}/withdraw`, data: {} },
        { method: 'POST', path: '/events', data: {} },
        { method: 'POST', path: '/attachments', data: {} },
        { method: 'PUT', path: '/attachments', data: {} },
        { method: 'DELETE', path: `/attachments?attachmentId=${attachmentId}`, data: {} },
      ]
      if (role !== 'buyer') {
        for (const write of writes) {
          expect((await request.fetch(`${portalBase}${write.path}`, { method: write.method, data: write.data, headers })).status(), `${role} ${write.method} ${write.path}`).toBe(403)
        }
        const detail = await request.get(`/api/warranty_claims?id=${claimId}`, { headers: { Authorization: `Bearer ${token}` } })
        const body = await readJsonSafe<{ items: Array<{ status: string }> }>(detail)
        expect(body?.items[0]?.status).toBe('draft')
      } else {
        const intake = await request.post(`${portalBase}/claims`, {
          headers,
          data: { reasonCode: 'defective', lines: [{ faultDescription: 'Buyer still submits', qtyClaimed: 1 }] },
        })
        expect(intake.status()).toBe(201)
        const created = await readJsonSafe<{ claimId: string }>(intake)
        expect(created?.claimId).toBeTruthy()
        claimIds.push(created!.claimId)
        const createdDetail = await request.get(`${portalBase}/claims/${created!.claimId}`, { headers })
        expect((await readJsonSafe<{ item: { status: string } }>(createdDetail))?.item.status).toBe('submitted')
        expect((await request.post(`${portalBase}/claims/${claimId}/submit`, { headers })).status()).toBe(200)
        expect((await request.post(`${portalBase}/claims/${claimId}/withdraw`, { headers })).status()).toBe(200)
      }
    } finally {
      for (const claimId of claimIds.reverse()) await cancelThenDeleteClaimIfPossible(request, token, claimId)
      if (userId) await deleteCustomerUserFixture(request, token, userId)
      if (roleId) await deleteCustomerRoleFixture(request, token, roleId)
      await deleteCustomerCompanyFixture(request, token, companyId)
    }
  })
}

for (const role of ['viewer', 'buyer'] as const) {
  test(`TC-WC-9110: ${role} portal controls respect permissions and preserve action recovery`, async ({ request, browser }, testInfo) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(token)
    const companyId = await createCustomerCompanyFixture(request, token)
    let roleId: string | null = null
    let userId: string | null = null
    let claimId: string | null = null
    const attachmentIds: string[] = []
    const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL })
    try {
      roleId = (await createCustomerRoleFixture(request, token, {
        features: ['portal.account.manage', 'portal.warranty_claims.view', ...(role === 'buyer' ? ['portal.warranty_claims.manage'] : [])],
      })).id
      const user = await createCustomerUserFixture(request, token, { customerEntityId: companyId, roleIds: [roleId] })
      userId = user.id
      const session = await portalLogin(request, { ...user, tenantId })
      const headers = portalCookieHeaders(session)
      const organizationResponse = await request.get(`/api/directory/organizations?view=manage&ids=${organizationId}&tenantId=${tenantId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(organizationResponse.status()).toBe(200)
      const organization = await readJsonSafe<{ items: Array<{ slug: string }> }>(organizationResponse)
      const orgSlug = organization?.items[0]?.slug
      expect(orgSlug).toBeTruthy()
      const claim = await createClaimFixture(request, token, {
        claimType: 'warranty', customerId: companyId, reasonCode: 'defective',
        lines: [{ lineNo: 1, faultDescription: 'Portal recovery regression', qtyClaimed: 1 }],
      })
      claimId = claim.id!
      const baseURL = testInfo.project.use.baseURL!
      await context.addCookies([
        { name: 'customer_auth_token', value: session.authToken, url: baseURL, sameSite: 'Lax' },
        { name: 'customer_session_token', value: session.sessionToken, url: baseURL, sameSite: 'Lax' },
        { name: 'locale', value: 'en', url: baseURL, sameSite: 'Lax' },
      ])
      const page = await context.newPage()
      await page.setViewportSize({ width: 390, height: 844 })
      const detailPath = `/api/warranty_claims/portal/claims/${claimId}`
      await page.goto(`/${orgSlug}/portal/claims`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('heading', { name: 'My claims', exact: true })).toBeVisible()
      const newClaim = page.getByRole('link', { name: 'New claim', exact: true })
      await expect(newClaim).toHaveCount(role === 'buyer' ? 1 : 0)
      if (role === 'buyer') {
        await newClaim.click()
        const steps = page.locator('[data-slot="step-indicator"]')
        await expect(steps.locator('[data-slot="step-indicator-item"]')).toHaveCount(4)
        await expect.poll(() => steps.evaluate((element) => {
          const bounds = element.getBoundingClientRect()
          return element.scrollWidth <= element.clientWidth && bounds.right <= window.innerWidth
        })).toBe(true)
      }
      await page.goto(`/${orgSlug}/portal/claims/${claimId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(claim.claimNumber!, { exact: true })).toBeVisible()
      if (role === 'viewer') {
        await expect(page.getByRole('button', { name: 'Submit claim', exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Withdraw claim', exact: true })).toHaveCount(0)
        await expect(page.getByRole('textbox')).toHaveCount(0)
        await expect(page.locator('input[type="file"]')).toHaveCount(0)
        const before = await request.get(detailPath, { headers })
        const beforeBody = await readJsonSafe<unknown>(before)
        expect((await request.post(`${detailPath}/submit`, { headers })).status()).toBe(403)
        expect((await request.post(`${portalBase}/events`, { headers, data: { claimId, body: 'Refused viewer comment' } })).status()).toBe(403)
        expect(await readJsonSafe<unknown>(await request.get(detailPath, { headers }))).toEqual(beforeBody)
        await page.screenshot({ path: testInfo.outputPath('viewer-read-only-mobile.png'), fullPage: true })
      } else {
        const submitTrigger = page.getByRole('button', { name: 'Submit claim', exact: true })
        const withdrawTrigger = page.getByRole('button', { name: 'Withdraw claim', exact: true })
        for (const trigger of [submitTrigger, withdrawTrigger]) {
          await expect(trigger).toBeVisible()
          const bounds = await trigger.boundingBox()
          expect(bounds).not.toBeNull()
          expect(bounds!.x).toBeGreaterThanOrEqual(0)
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
          const isUnclipped = await trigger.evaluate((element) => {
            const bounds = element.getBoundingClientRect()
            return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))
          })
          expect(isUnclipped).toBe(true)
        }
        await page.screenshot({ path: testInfo.outputPath('buyer-actions-mobile.png'), fullPage: true })
        await context.addCookies([{ name: 'locale', value: 'pl', url: baseURL, sameSite: 'Lax' }])
        await page.reload({ waitUntil: 'domcontentloaded' })
        const polishWithdraw = page.getByRole('button', { name: plDict['warranty_claims.portal.detail.withdraw'], exact: true })
        await expect(polishWithdraw).toBeVisible()
        expect(await polishWithdraw.evaluate((element) => {
          const bounds = element.getBoundingClientRect()
          return bounds.x >= 0 && bounds.right <= window.innerWidth
            && element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))
        })).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('buyer-actions-polish-mobile.png'), fullPage: true })
        await context.addCookies([{ name: 'locale', value: 'en', url: baseURL, sameSite: 'Lax' }])
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(submitTrigger).toBeEnabled()
        await page.route(`**${detailPath}/submit`, (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ ok: false }) }))
        await submitTrigger.click()
        const dialog = page.getByRole('dialog')
        await dialog.press('Control+Enter')
        await expect(page.getByRole('main', { includeHidden: true }).getByText('The claim could not be submitted.', { exact: true })).toBeVisible()
        await dialog.press('Escape')
        await expect(dialog).toHaveCount(0)
        await expect(submitTrigger).toBeFocused()
        await page.unroute(`**${detailPath}/submit`)
        const comment = page.getByRole('textbox')
        await comment.fill('Own comment should refresh the claim version before submitting')
        const commentResponse = page.waitForResponse((response) => response.url().endsWith(`${portalBase}/events`) && response.request().method() === 'POST')
        await page.getByRole('button', { name: 'Send', exact: true }).click()
        expect((await commentResponse).status()).toBe(200)
        await expect(submitTrigger).toBeEnabled()
        const current = await readJsonSafe<{ item: { updatedAt: string } }>(await request.get(detailPath, { headers }))
        const actionResponse = page.waitForResponse((response) => response.url().endsWith(`${detailPath}/submit`) && response.request().method() === 'POST')
        await submitTrigger.click()
        await page.getByRole('dialog').press('Control+Enter')
        const submitted = await actionResponse
        expect(submitted.request().headers()['x-om-ext-optimistic-lock-expected-updated-at']).toBe(current?.item.updatedAt)
        expect(submitted.status()).toBe(200)
        await expect(page.getByRole('dialog')).toHaveCount(0)
        await expect(submitTrigger).toHaveCount(0)

        // Upload evidence while submitted, verify Replace/Delete appear, then move to in_review and verify UI hides them
        const upload = await request.post(`${portalBase}/attachments`, {
          headers,
          multipart: {
            claimId,
            file: { name: 'evidence.png', mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
          },
        })
        expect(upload.status()).toBe(200)
        const uploadedId = (await readJsonSafe<{ item?: { id: string } }>(upload))?.item?.id
        if (uploadedId) attachmentIds.push(uploadedId)
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('link', { name: 'evidence.png', exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Replace evidence.png', exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Delete evidence.png', exact: true })).toBeVisible()

        await transitionAndExpect(request, token, claim, 'in_review')
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.getByRole('link', { name: 'evidence.png', exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Replace evidence.png', exact: true })).toHaveCount(0)
        await expect(page.getByRole('button', { name: 'Delete evidence.png', exact: true })).toHaveCount(0)
      }
    } finally {
      await context.close()
      for (const attachmentId of attachmentIds) {
        await deleteAttachmentIfExists(request, token, attachmentId)
      }
      await cancelThenDeleteClaimIfPossible(request, token, claimId)
      if (userId) await deleteCustomerUserFixture(request, token, userId)
      if (roleId) await deleteCustomerRoleFixture(request, token, roleId)
      await deleteCustomerCompanyFixture(request, token, companyId)
    }
  })
}

test('TC-WC-9110: view-granted accounts without CRM linkage can read organization-level intake data', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId } = getTokenContext(token)
  let roleId: string | null = null
  let userId: string | null = null
  try {
    roleId = (await createCustomerRoleFixture(request, token, { features: ['portal.warranty_claims.view'] })).id
    const user = await createCustomerUserFixture(request, token, { roleIds: [roleId] })
    userId = user.id
    const session = await portalLogin(request, { ...user, tenantId })
    const headers = portalCookieHeaders(session)

    expect((await request.get(`${portalBase}/options`, { headers })).status()).toBe(200)
    expect((await request.get(`${portalBase}/troubleshooting`, { headers })).status()).toBe(200)
    expect((await request.get(`${portalBase}/claims`, { headers })).status()).toBe(403)
  } finally {
    if (userId) await deleteCustomerUserFixture(request, token, userId)
    if (roleId) await deleteCustomerRoleFixture(request, token, roleId)
  }
})

test('TC-WC-9110: manage without view cannot create an unreadable claim', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId } = getTokenContext(token)
  const companyId = await createCustomerCompanyFixture(request, token)
  let roleId: string | null = null
  let userId: string | null = null
  let createdClaimId: string | null = null
  try {
    roleId = (await createCustomerRoleFixture(request, token, { features: ['portal.account.manage', 'portal.warranty_claims.manage'] })).id
    const user = await createCustomerUserFixture(request, token, { customerEntityId: companyId, roleIds: [roleId] })
    userId = user.id
    const headers = portalCookieHeaders(await portalLogin(request, { ...user, tenantId }))
    expect((await request.get(`${portalBase}/options`, { headers })).status()).toBe(403)
    const response = await request.post(`${portalBase}/claims`, {
      headers,
      data: { reasonCode: 'defective', lines: [{ faultDescription: 'Manage-only authorization fixture', qtyClaimed: 1 }] },
    })
    if (response.ok()) createdClaimId = (await readJsonSafe<{ claimId: string }>(response))?.claimId ?? null
    expect(response.status()).toBe(403)
  } finally {
    await cancelThenDeleteClaimIfPossible(request, token, createdClaimId)
    if (userId) await deleteCustomerUserFixture(request, token, userId)
    if (roleId) await deleteCustomerRoleFixture(request, token, roleId)
    await deleteCustomerCompanyFixture(request, token, companyId)
  }
})

test('TC-WC-9110: concurrent lifecycle transition and evidence mutations enforce atomic evidence lock', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId } = getTokenContext(token)
  const companyId = await createCustomerCompanyFixture(request, token)
  let roleId: string | null = null
  let userId: string | null = null
  let claimId: string | null = null
  const attachmentIds: string[] = []
  try {
    roleId = (await createCustomerRoleFixture(request, token, {
      features: ['portal.account.manage', 'portal.warranty_claims.view', 'portal.warranty_claims.manage'],
    })).id
    const user = await createCustomerUserFixture(request, token, { customerEntityId: companyId, roleIds: [roleId] })
    userId = user.id
    const headers = portalCookieHeaders(await portalLogin(request, { ...user, tenantId }))
    const draft = await createClaimFixture(request, token, {
      claimType: 'warranty', customerId: companyId, reasonCode: 'defective',
      lines: [{ lineNo: 1, faultDescription: 'Atomic evidence lock fixture', qtyClaimed: 1 }],
    })
    claimId = draft.id!
    const submitted = await submitAndExpect(request, token, draft)

    const upload = await request.post(`${portalBase}/attachments`, {
      headers,
      multipart: {
        claimId,
        file: { name: 'race-evidence.txt', mimeType: 'text/plain', buffer: Buffer.from('original-evidence') },
      },
    })
    expect(upload.status()).toBe(200)
    const uploaded = await readJsonSafe<{ item?: { id: string } }>(upload)
    const attachmentId = uploaded?.item?.id
    expect(attachmentId).toBeTruthy()
    if (attachmentId) attachmentIds.push(attachmentId)

    const [transitionRes, deleteRes] = await Promise.all([
      transitionClaim(request, token, { id: claimId, toStatus: 'in_review' }, submitted.updatedAt),
      request.delete(`${portalBase}/attachments?attachmentId=${attachmentId}`, { headers }),
    ])
    expect(transitionRes.status()).toBe(200)
    expect([200, 400]).toContain(deleteRes.status())

    const afterClaim = await readClaim(request, token, claimId)
    expect(afterClaim.status).toBe('in_review')
    const listAfter = await request.get(`${portalBase}/attachments?claimId=${claimId}`, { headers })
    expect(listAfter.status()).toBe(200)
    const itemsAfter = (await readJsonSafe<{ items: Array<{ id: string }> }>(listAfter))?.items ?? []

    if (deleteRes.status() === 400) {
      expect(itemsAfter.some((item) => item.id === attachmentId)).toBe(true)
      const replaceBlocked = await request.put(`${portalBase}/attachments`, {
        headers,
        multipart: {
          claimId,
          attachmentId: attachmentId!,
          file: { name: 'replacement.txt', mimeType: 'text/plain', buffer: Buffer.from('replacement') },
        },
      })
      expect(replaceBlocked.status()).toBe(400)
      const deleteBlocked = await request.delete(`${portalBase}/attachments?attachmentId=${attachmentId}`, { headers })
      expect(deleteBlocked.status()).toBe(400)
    } else {
      // Delete serialized before transition; upload a fresh attachment (allowed post-review) and assert PUT/DELETE refuse in in_review.
      const postReviewUpload = await request.post(`${portalBase}/attachments`, {
        headers,
        multipart: {
          claimId,
          file: { name: 'followup.txt', mimeType: 'text/plain', buffer: Buffer.from('followup') },
        },
      })
      expect(postReviewUpload.status()).toBe(200)
      const followupId = (await readJsonSafe<{ item?: { id: string } }>(postReviewUpload))?.item?.id
      expect(followupId).toBeTruthy()
      if (followupId) attachmentIds.push(followupId)
      const deleteBlocked = await request.delete(`${portalBase}/attachments?attachmentId=${followupId}`, { headers })
      expect(deleteBlocked.status()).toBe(400)
      const replaceBlocked = await request.put(`${portalBase}/attachments`, {
        headers,
        multipart: {
          claimId,
          attachmentId: followupId!,
          file: { name: 'replacement.txt', mimeType: 'text/plain', buffer: Buffer.from('replacement') },
        },
      })
      expect(replaceBlocked.status()).toBe(400)
    }
  } finally {
    for (const attachmentId of attachmentIds) {
      await deleteAttachmentIfExists(request, token, attachmentId)
    }
    await cancelThenDeleteClaimIfPossible(request, token, claimId)
    if (userId) await deleteCustomerUserFixture(request, token, userId)
    if (roleId) await deleteCustomerRoleFixture(request, token, roleId)
    await deleteCustomerCompanyFixture(request, token, companyId)
  }
})

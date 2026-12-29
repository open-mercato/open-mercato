import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createMinimalRoleUser,
  createMultiOrgAdmin,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { createCheckoutClientHeaders, createFixedTemplateInput } from './helpers/fixtures'

/**
 * TC-CHKT-051: Pay Links follow the organization selected in the top bar (#12725).
 *
 * Checkout used to pin every staff request to the JWT home organization, while
 * `/api/attachments` stores uploads in the selected organization. A non-superadmin
 * admin who switched organizations therefore saved the link in the home
 * organization and its logo in the selected one, and the public logo route
 * returned 404. Superadmin tests miss this because a superadmin's token
 * organization always equals the selected one.
 */

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const LINK_ENTITY_ID = 'checkout:checkout_link'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const CHECKOUT_FEATURES = [
  'checkout.view',
  'checkout.create',
  'checkout.edit',
  'checkout.delete',
  'sales.orders.view',
  'customers.people.view',
  'attachments.view',
  'attachments.manage',
]

function selectedOrgHeaders(organizationId: string): Record<string, string> {
  return { Cookie: `om_selected_org=${organizationId}` }
}

async function listLinkIds(
  request: APIRequestContext,
  actor: ScopedActor,
  organizationId: string,
  search: string,
): Promise<string[]> {
  const response = await apiRequest(request, 'GET', `/api/checkout/links?search=${encodeURIComponent(search)}`, {
    token: actor.token,
    headers: selectedOrgHeaders(organizationId),
  })
  expect(response.status(), `GET /api/checkout/links in ${organizationId}`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
  return (body?.items ?? []).map((item) => String(item.id))
}

async function readStoredOrganizations(linkId: string, attachmentId: string) {
  return withClient(async (client) => {
    const link = await client.query<{ organization_id: string }>(
      'select organization_id from checkout_links where id = $1',
      [linkId],
    )
    const attachment = await client.query<{ organization_id: string; record_id: string }>(
      'select organization_id, record_id from attachments where id = $1',
      [attachmentId],
    )
    return {
      linkOrganizationId: link.rows[0]?.organization_id ?? null,
      attachmentOrganizationId: attachment.rows[0]?.organization_id ?? null,
      attachmentRecordId: attachment.rows[0]?.record_id ?? null,
    }
  })
}

async function deleteInEitherOrganization(
  request: APIRequestContext,
  actor: ScopedActor | null,
  path: string | null,
): Promise<void> {
  if (!actor || !path) return
  for (const organizationId of [actor.otherOrgId, actor.homeOrgId]) {
    if (!organizationId) continue
    await apiRequest(request, 'DELETE', path, {
      token: actor.token,
      headers: selectedOrgHeaders(organizationId),
    }).catch(() => undefined)
  }
}

test.describe('TC-CHKT-051: Pay Links follow the selected organization', () => {
  test('a non-superadmin admin creates a pay link with a logo in a switched organization', async ({ page, request }) => {
    let admin: ScopedActor | null = null
    let outsider: ScopedActor | null = null
    let linkId: string | null = null
    let attachmentId: string | null = null

    try {
      admin = await createMultiOrgAdmin(request, { features: CHECKOUT_FEATURES, label: 'checkout-selected-org' })
      const selectedOrgId = expectId(admin.otherOrgId, 'Multi-org admin needs a second organization')
      expect(selectedOrgId).not.toBe(admin.homeOrgId)

      const draftRecordId = randomUUID()
      const logo = await uploadAttachmentFixture(request, admin.token, {
        entityId: LINK_ENTITY_ID,
        recordId: draftRecordId,
        fileName: 'selected-org-logo.png',
        mimeType: 'image/png',
        buffer: PNG,
        selectedOrgId,
      })
      attachmentId = logo.id

      const input = createFixedTemplateInput({ status: 'active' })
      const createResponse = await apiRequest(request, 'POST', '/api/checkout/links', {
        token: admin.token,
        headers: admin.selectedOrgHeaders,
        data: { ...input, logoAttachmentId: logo.id },
      })
      const created = await readJsonSafe<{ id?: string; slug?: string }>(createResponse)
      expect(createResponse.status(), `POST /api/checkout/links: ${JSON.stringify(created)}`).toBe(201)
      linkId = expectId(created?.id, 'Created link id')
      const slug = expectId(created?.slug, 'Created link slug')

      const transferResponse = await apiRequest(request, 'POST', '/api/attachments/transfer', {
        token: admin.token,
        headers: admin.selectedOrgHeaders,
        data: { entityId: LINK_ENTITY_ID, attachmentIds: [logo.id], fromRecordId: draftRecordId, toRecordId: linkId },
      })
      expect(transferResponse.status(), 'POST /api/attachments/transfer').toBe(200)

      expect(await readStoredOrganizations(linkId, logo.id)).toEqual({
        linkOrganizationId: selectedOrgId,
        attachmentOrganizationId: selectedOrgId,
        attachmentRecordId: linkId,
      })

      expect(await listLinkIds(request, admin, selectedOrgId, input.name)).toEqual([linkId])
      expect(await listLinkIds(request, admin, admin.homeOrgId, input.name)).toEqual([])

      const detailInSelected = await apiRequest(request, 'GET', `/api/checkout/links/${linkId}`, {
        token: admin.token,
        headers: admin.selectedOrgHeaders,
      })
      expect(detailInSelected.status()).toBe(200)
      expect((await readJsonSafe<{ logoAttachmentId?: string }>(detailInSelected))?.logoAttachmentId).toBe(logo.id)
      const detailInHome = await apiRequest(request, 'GET', `/api/checkout/links/${linkId}`, {
        token: admin.token,
        headers: selectedOrgHeaders(admin.homeOrgId),
      })
      expect(detailInHome.status()).toBe(404)

      const logoResponse = await page.request.get(
        `${BASE_URL}/api/checkout/pay/${encodeURIComponent(slug)}/logo`,
        { headers: createCheckoutClientHeaders() },
      )
      expect(logoResponse.status(), 'Anonymous GET /api/checkout/pay/<slug>/logo').toBe(200)
      expect(logoResponse.headers()['content-type']).toBe('image/png')

      const isLinkList = (response: { url: () => string; request: () => { method: () => string } }) =>
        new URL(response.url()).pathname === '/api/checkout/links' && response.request().method() === 'GET'
      await admin.openSession(page)
      const [selectedList] = await Promise.all([
        page.waitForResponse(isLinkList),
        page.goto('/backend/checkout/pay-links'),
      ])
      expect(selectedList.status()).toBe(200)
      await expect(page.getByRole('cell', { name: input.name, exact: true })).toBeVisible()
      await admin.openSession(page, { selectedOrgId: admin.homeOrgId })
      const [homeList] = await Promise.all([
        page.waitForResponse(isLinkList),
        page.goto('/backend/checkout/pay-links'),
      ])
      expect(homeList.status()).toBe(200)
      const homeListIds = ((await homeList.json()) as { items?: Array<{ id?: string }> }).items?.map((item) => item.id) ?? []
      expect(homeListIds).not.toContain(linkId)
      await expect(page.getByRole('cell', { name: input.name, exact: true })).toHaveCount(0)

      outsider = await createMinimalRoleUser(request, { features: CHECKOUT_FEATURES, label: 'checkout-outsider' })
      expect(outsider.homeOrgId).not.toBe(selectedOrgId)

      const outsiderRead = await apiRequest(request, 'GET', `/api/checkout/links/${linkId}`, { token: outsider.token })
      expect(outsiderRead.status(), 'Outsider reads the link in its own organization').toBe(404)
      const outsiderUpdate = await apiRequest(request, 'PUT', `/api/checkout/links/${linkId}`, {
        token: outsider.token,
        data: { title: 'Outsider rename' },
      })
      expect(outsiderUpdate.status(), 'Outsider updates the link in its own organization').toBe(404)
      expect(await listLinkIds(request, outsider, outsider.homeOrgId, input.name)).toEqual([])

      const forgedRead = await apiRequest(request, 'GET', `/api/checkout/links/${linkId}`, {
        token: outsider.token,
        headers: selectedOrgHeaders(selectedOrgId),
      })
      expect(forgedRead.status(), 'Outsider selects an organization it cannot access (read)').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(forgedRead))?.code).toBe('organization_selection_invalid')
      const forgedUpdate = await apiRequest(request, 'PUT', `/api/checkout/links/${linkId}`, {
        token: outsider.token,
        headers: selectedOrgHeaders(selectedOrgId),
        data: { title: 'Outsider rename' },
      })
      expect(forgedUpdate.status(), 'Outsider selects an organization it cannot access (update)').toBe(422)
      const forgedDelete = await apiRequest(request, 'DELETE', `/api/checkout/links/${linkId}`, {
        token: outsider.token,
        headers: selectedOrgHeaders(selectedOrgId),
      })
      expect(forgedDelete.status(), 'Outsider selects an organization it cannot access (delete)').toBe(422)

      const unchanged = await apiRequest(request, 'GET', `/api/checkout/links/${linkId}`, {
        token: admin.token,
        headers: admin.selectedOrgHeaders,
      })
      expect(unchanged.status()).toBe(200)
      expect((await readJsonSafe<{ title?: string }>(unchanged))?.title).toBe(input.title)
    } finally {
      await deleteInEitherOrganization(request, admin, linkId ? `/api/checkout/links/${encodeURIComponent(linkId)}` : null)
      await deleteInEitherOrganization(request, admin, attachmentId ? `/api/attachments?id=${encodeURIComponent(attachmentId)}` : null)
      await outsider?.cleanup()
      await admin?.cleanup()
    }
  })
})

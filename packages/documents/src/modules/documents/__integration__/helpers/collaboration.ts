import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export type CreatedDocument = { id: string; updatedAt: string }
export type TestUser = { id: string; roleId: string; email: string; name: string; token: string }
export const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const PASSWORD = 'DocsRecovery1!Pass'

export async function createCollaborator(
  request: APIRequestContext,
  adminToken: string,
  stamp: number,
): Promise<TestUser> {
  const scope = getTokenContext(adminToken)
  const roleId = await createRoleFixture(request, adminToken, {
    name: `Documents collaborator ${stamp}`,
    tenantId: scope.tenantId,
  })
  await setRoleAclFeatures(request, adminToken, {
    roleId,
    features: ['documents.view', 'documents.edit'],
    organizations: null,
  })
  const email = `tc-documents-collaborator-${stamp}@example.com`
  const name = `Documents collaborator ${stamp}`
  const id = await createUserFixture(request, adminToken, {
    email,
    password: PASSWORD,
    organizationId: scope.organizationId,
    roles: [roleId],
    name,
  })
  return { id, roleId, email, name, token: await getAuthToken(request, email, PASSWORD) }
}

export async function authenticateContext(context: BrowserContext, user: TestUser): Promise<void> {
  const scope = getTokenContext(user.token)
  await context.addCookies([
    { name: 'auth_token', value: user.token, url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: scope.tenantId, url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_selected_org', value: scope.organizationId, url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_demo_notice_ack', value: 'ack', url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_cookie_notice_ack', value: 'ack', url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_feedback_suppress', value: '1', url: BASE_URL, sameSite: 'Lax' },
  ])
}

export async function appendEditorText(page: Page, value: string): Promise<void> {
  const editor = page.locator('.ProseMirror:visible').first()
  await editor.focus()
  await editor.evaluate((root) => {
    const range = root.ownerDocument.createRange()
    range.selectNodeContents(root)
    range.collapse(false)
    const selection = root.ownerDocument.defaultView?.getSelection()
    if (!selection) throw new Error('Browser selection is unavailable')
    selection.removeAllRanges()
    selection.addRange(range)
    root.ownerDocument.dispatchEvent(new Event('selectionchange'))
  })
  await page.keyboard.type(value)
}

export async function createDocument(
  request: APIRequestContext,
  token: string,
  title: string,
): Promise<CreatedDocument> {
  const response = await apiRequest(request, 'POST', '/api/documents', {
    token,
    data: { title, folderId: null },
  })
  const body = await readJsonSafe<{ id?: string; updatedAt?: string }>(response)
  expect(response.status()).toBe(201)
  return {
    id: expectId(body?.id, 'document id'),
    updatedAt: expectId(body?.updatedAt, 'document updatedAt'),
  }
}

export async function deleteDocument(
  request: APIRequestContext,
  token: string | null,
  document: CreatedDocument | null,
): Promise<void> {
  if (!token || !document) return
  const detail = await apiRequest(request, 'GET', `/api/documents/${document.id}`, { token })
  if (detail.status() === 404) return
  expect(detail.status()).toBe(200)
  const body = await readJsonSafe<{ updatedAt?: string }>(detail)
  const deleted = await request.fetch(`/api/documents/${document.id}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      [OPTIMISTIC_LOCK_HEADER_NAME]: expectId(body?.updatedAt, 'document cleanup revision'),
    },
  })
  expect([200, 204, 404]).toContain(deleted.status())
}

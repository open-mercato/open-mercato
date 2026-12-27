import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { COLLAB_INTEGRATION_ENABLED, ensureManagedCollabSidecar } from './helpers/collabSidecar'
import {
  appendEditorText,
  authenticateContext,
  BASE_URL,
  createCollaborator,
  createDocument,
  deleteDocument,
  type TestUser,
} from './helpers/collaboration'

export const integrationMeta = {
  dependsOnModules: ['documents'],
}

test('TC-DOCUMENTS-031: recover a saved draft after stalled sync and collaborate with a second editor', async ({ browser, page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = Date.now()
  const document = await createDocument(request, token, `TC-DOCUMENTS-031 ${stamp}`)
  const apiPath = `/api/documents/${document.id}`
  const editorPath = `/backend/documents/${document.id}`
  const secondContext = await browser.newContext({ baseURL: BASE_URL })
  let collaborator: TestUser | null = null
  let sidecar: Awaited<ReturnType<typeof ensureManagedCollabSidecar>> = null
  try {
    const response = await apiRequest(request, 'GET', `${apiPath}/collab-token`, { token })
    expect(response.status()).toBe(200)
    expect(response.headers()['cache-control']).toContain('no-store')
    const configuration = await readJsonSafe<{ collaborationStatus?: string; url?: string | null }>(response)
    if (!COLLAB_INTEGRATION_ENABLED && process.env.OM_TEST_MANAGED_DOCUMENTS !== '1' && configuration?.collaborationStatus === 'disabled') {
      expect(configuration.url).toBeNull()
      await login(page, 'admin')
      await page.goto(editorPath, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Collaboration disabled', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Retry collaboration' })).toHaveCount(0)
      return
    }
    expect(configuration?.collaborationStatus).toBe('configured')
    const endpoint = new URL(expectId(configuration?.url, 'collaboration URL'))
    expect(endpoint.searchParams.get('collaborationGeneration')).toMatch(/^[1-9]\d*$/)
    const standaloneSidecar = process.env.OM_TEST_APP_ROOT && process.env.NEXT_PUBLIC_DOCUMENTS_COLLAB_URL === endpoint.origin
    if (COLLAB_INTEGRATION_ENABLED || standaloneSidecar) sidecar = await ensureManagedCollabSidecar(BASE_URL)

    collaborator = await createCollaborator(request, token, stamp)
    const shareResponse = await apiRequest(request, 'POST', `${apiPath}/shares`, {
      token,
      data: { principalType: 'user', principalId: collaborator.id, permission: 'editor' },
    })
    expect([200, 201]).toContain(shareResponse.status())
    const share = await readJsonSafe<{ id: string; updatedAt: string }>(shareResponse)

    await login(page, 'admin')
    let stall = true
    await page.routeWebSocket((url) => url.origin === endpoint.origin && url.pathname === endpoint.pathname, (socket) => {
      if (!stall) socket.connectToServer()
    })
    await page.goto(editorPath, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Connected without sync', { exact: true })).toBeVisible()
    const retry = page.getByRole('button', { name: 'Retry collaboration' })
    const draft = `draft-${stamp}`
    const [saved] = await Promise.all([
      page.waitForResponse((result) => result.request().method() === 'PUT' && new URL(result.url()).pathname === `${apiPath}/content`),
      appendEditorText(page, draft).then(async () => {
        stall = false
        await retry.click()
      }),
    ])
    expect(saved.status()).toBe(200)
    const live = page.getByText('Live', { exact: true })
    await expect(live).toBeVisible()
    const editor = page.getByRole('article')
    await expect(editor).toContainText(draft)

    await authenticateContext(secondContext, collaborator)
    const peer = await secondContext.newPage()
    await peer.goto(editorPath, { waitUntil: 'domcontentloaded' })
    await expect(peer.getByText('Live', { exact: true })).toBeVisible()
    await expect(peer.getByRole('article')).toContainText(draft)
    const peerText = `peer-${stamp}`
    await appendEditorText(peer, ` ${peerText}`)
    await expect(editor).toContainText(peerText)
    await expect(editor.getByLabel(collaborator.name, { exact: true })).toBeVisible()
    const ownerText = `owner-${stamp}`
    await appendEditorText(page, ` ${ownerText}`)
    await expect(peer.getByRole('article')).toContainText(ownerText)
    await expect.poll(async () => {
      const content = await apiRequest(request, 'GET', `${apiPath}/content`, { token })
      return (await readJsonSafe<{ contentText: string }>(content))?.contentText
    }).toContain(ownerText)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(live).toBeVisible()
    await expect(editor).toContainText(peerText)
    await expect(editor).toContainText(ownerText)

    const downgrade = await request.put(`${apiPath}/shares`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [OPTIMISTIC_LOCK_HEADER_NAME]: expectId(share?.updatedAt, 'share timestamp'),
      },
      data: { id: expectId(share?.id, 'share id'), permission: 'viewer' },
    })
    expect(downgrade.status()).toBe(200)
    await expect(peer.getByText('You can view this document, but your access tier cannot edit it.')).toBeVisible()
    await expect(peer.getByRole('button', { name: 'Retry collaboration' })).toHaveCount(0)
  } finally {
    await secondContext.close()
    await page.close()
    await sidecar?.stop()
    await deleteDocument(request, token, document)
    await deleteUserIfExists(request, token, collaborator?.id ?? null)
    await deleteRoleIfExists(request, token, collaborator?.roleId ?? null)
  }
})

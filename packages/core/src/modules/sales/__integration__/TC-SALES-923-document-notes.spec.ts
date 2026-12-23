import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

/**
 * TC-SALES-923: Sales document notes clarity (#923)
 *
 * Verifies the spec requirements (.ai/specs/2026-11-21-sales-document-notes-clarity.md):
 * - Quote and order creation expose the formatted Markdown toolbar on "Document note"
 *   with localized purpose copy distinguishing it from "Team notes".
 * - Reopening the created document shows the persisted Markdown under "Document note"
 *   in Details, while the "Team notes" tab holds independent dated history notes.
 * - Editing and clearing the Document note in Details updates only the document record
 *   and leaves Team note IDs, bodies, and count unchanged.
 * - Cancelling a Details draft sends no PUT; cancelling a Team note draft sends no POST.
 * - Narrow mobile viewport (390px) keeps controls usable and help copy wrapped without overflow.
 */

type DocumentKind = 'quote' | 'order'

type SalesNoteRow = {
  id: string
  body: string
}

async function readDocumentComment(
  request: APIRequestContext,
  token: string,
  kind: DocumentKind,
  id: string,
): Promise<string | null> {
  const endpoint = kind === 'order' ? '/api/sales/orders' : '/api/sales/quotes'
  const response = await apiRequest(request, 'GET', `${endpoint}?id=${encodeURIComponent(id)}&pageSize=1`, { token })
  expect(response.status(), `GET ${endpoint}`).toBe(200)
  const payload = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  const row = payload?.items?.find((item) => item.id === id)
  expect(row, `${kind} ${id} should exist`).toBeTruthy()
  const value = row?.comment ?? row?.comments ?? null
  return typeof value === 'string' ? value : null
}

async function readTeamNotes(
  request: APIRequestContext,
  token: string,
  kind: DocumentKind,
  id: string,
): Promise<SalesNoteRow[]> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/sales/notes?contextType=${kind}&contextId=${encodeURIComponent(id)}&pageSize=50`,
    { token },
  )
  expect(response.status(), 'GET /api/sales/notes').toBe(200)
  const payload = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  return (payload?.items ?? []).map((item) => ({
    id: String(item.id ?? ''),
    body: String(item.body ?? ''),
  }))
}

async function fillFormattedDocumentNote(page: Page, plainPrefix: string, boldWord: string): Promise<void> {
  const editorContainer = page.getByTestId('mdx-editor-container').first()
  await expect(editorContainer).toBeVisible({ timeout: 20_000 })

  const editable = editorContainer.locator('.om-mdx-prose[contenteditable="true"]').first()
  await expect(editable).toBeVisible({ timeout: 20_000 })
  await editable.click()
  await page.keyboard.type(`${plainPrefix} `)

  const boldButton = editorContainer.getByRole('radio', { name: 'Bold', exact: true }).first()
  await expect(boldButton).toBeVisible({ timeout: 10_000 })
  await boldButton.click()
  await page.keyboard.type(boldWord)
}

async function addDraftOrderLine(page: Page, name: string): Promise<void> {
  const main = page.getByRole('main')
  await main.getByRole('button', { name: 'Add item', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Add line' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByRole('button', { name: /Custom line/i }).click()
  await dialog.getByLabel('Name', { exact: false }).fill(name)
  await dialog.getByPlaceholder('0.00').fill('25')
  await dialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('1')
  await dialog.getByRole('button', { name: 'Add item', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 10_000 })
}

async function openDocumentNoteEditor(page: Page) {
  const fieldContainer = page
    .locator('[data-component-handle="section:ui.detail.DetailFieldsSection"] div.group', {
      has: page.getByText(/^Document note$/),
    })
    .first()
  await expect(fieldContainer).toBeVisible({ timeout: 20_000 })
  const textarea = fieldContainer.locator('textarea').first()
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (await textarea.isVisible().catch(() => false)) break
    await fieldContainer.click({ timeout: 2_000 }).catch(() => {})
    if (await textarea.waitFor({ state: 'visible', timeout: 1_500 }).then(() => true).catch(() => false)) break
  }
  await expect(textarea).toBeVisible({ timeout: 10_000 })
  return { fieldContainer, textarea }
}

test.describe('TC-SALES-923: Sales document note and team notes clarity', () => {
  for (const kind of ['quote', 'order'] as const) {
    test(`${kind}: formatted creation, Details edit/clear/cancel, and independent Team notes`, async ({ page, request }) => {
      test.slow()
      const token = await getAuthToken(request, 'admin')
      const suffix = randomUUID().slice(0, 8)
      const apiPath = kind === 'order' ? '/api/sales/orders' : '/api/sales/quotes'
      let documentId: string | null = null
      const createdNoteIds: string[] = []

      try {
        await login(page, 'admin')
        await page.goto(`/backend/sales/documents/create?kind=${kind}`, { waitUntil: 'domcontentloaded' })

        const main = page.getByRole('main')
        await expect(main.getByText('Document note', { exact: true })).toBeVisible({ timeout: 20_000 })
        await expect(
          main.getByText('Saved with this document and editable in Details. Use Team notes for dated notes.'),
        ).toBeVisible()

        await fillFormattedDocumentNote(page, `Initial ${kind} ${suffix}`, 'priority')

        if (kind === 'order') {
          await addDraftOrderLine(page, `TC-SALES-923 line ${suffix}`)
        }

        const createResponsePromise = page.waitForResponse(
          (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === apiPath,
          { timeout: 20_000 },
        )
        await main.getByRole('button', { name: 'Create', exact: true }).first().click()
        const createResponse = await createResponsePromise
        expect(createResponse.status(), `POST ${apiPath}`).toBe(201)
        const createBody = (await createResponse.json().catch(() => null)) as { id?: string; orderId?: string; quoteId?: string } | null
        documentId = createBody?.id ?? createBody?.orderId ?? createBody?.quoteId ?? null
        expect(documentId, 'created document id').toBeTruthy()

        await expect(page).toHaveURL(new RegExp(`/backend/sales/documents/${documentId}\\?kind=${kind}`), {
          timeout: 20_000,
        })

        // Verify persisted Markdown in document store
        const createdComment = await readDocumentComment(request, token, kind, documentId!)
        expect(createdComment).toContain(`Initial ${kind} ${suffix}`)
        expect(createdComment).toContain('**priority**')

        // Details shows Document note with persisted content
        const documentNoteCard = page
          .locator('[data-component-handle="section:ui.detail.DetailFieldsSection"] div.group', {
            has: page.getByText(/^Document note$/),
          })
          .first()
        await expect(documentNoteCard).toBeVisible({ timeout: 20_000 })
        await expect(documentNoteCard).toContainText(`Initial ${kind} ${suffix}`)
        await expect(documentNoteCard).toContainText('priority')

        // Switch to Team notes tab: verify copy, empty state, and Add note action
        const teamNotesTab = page.getByRole('button', { name: /^Team notes$/ }).first()
        await expect(teamNotesTab).toBeVisible({ timeout: 15_000 })
        await teamNotesTab.click()
        await expect(
          page.getByText('Team notes keep a dated history, separate from the document note.'),
        ).toBeVisible({ timeout: 10_000 })
        await expect(page.getByText('No notes yet.')).toBeVisible({ timeout: 10_000 })

        // Cancel a Team note draft -> no POST /api/sales/notes fires
        let notePostCount = 0
        const onNoteRequest = (req: import('@playwright/test').Request) => {
          if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/sales/notes') {
            notePostCount += 1
          }
        }
        page.on('request', onNoteRequest)

        await page.getByRole('button', { name: 'Add note', exact: true }).first().click()
        const notePlaceholder = page.getByPlaceholder('Write a team note…').first()
        await expect(notePlaceholder).toBeVisible({ timeout: 10_000 })
        await notePlaceholder.fill(`Cancelled team draft ${suffix}`)
        await page.getByRole('button', { name: 'Cancel', exact: true }).first().click()
        await expect(notePlaceholder).toHaveCount(0)
        expect(notePostCount, 'cancelling team note draft must not POST').toBe(0)
        expect(await readTeamNotes(request, token, kind, documentId!)).toHaveLength(0)
        expect(await readDocumentComment(request, token, kind, documentId!)).toBe(createdComment)

        page.off('request', onNoteRequest)

        // Add a formatted Team note -> persists in /api/sales/notes while Document note stays unchanged
        const teamNoteBody = `Team **handoff** note ${suffix}`
        await page.getByRole('button', { name: 'Add note', exact: true }).first().click()
        const noteTextarea = page.getByPlaceholder('Write a team note…').first()
        await expect(noteTextarea).toBeVisible({ timeout: 10_000 })
        await noteTextarea.fill(teamNoteBody)
        const noteCreatePromise = page.waitForResponse(
          (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/sales/notes',
          { timeout: 15_000 },
        )
        await noteTextarea.press('ControlOrMeta+Enter')
        const noteCreateResponse = await noteCreatePromise
        expect(noteCreateResponse.status(), 'POST /api/sales/notes').toBe(201)
        const noteCreatedPayload = (await noteCreateResponse.json().catch(() => null)) as { id?: string } | null
        if (noteCreatedPayload?.id) createdNoteIds.push(noteCreatedPayload.id)

        const notesBeforeEdit = await readTeamNotes(request, token, kind, documentId!)
        expect(notesBeforeEdit).toHaveLength(1)
        expect(notesBeforeEdit[0]?.body).toBe(teamNoteBody)
        expect(await readDocumentComment(request, token, kind, documentId!)).toBe(createdComment)

        // Edit Document note in Details (source-text Markdown textarea) and verify persistence after reload
        const editedComment = `Edited **${kind}** note ${suffix}\n- checked`
        const { textarea: editTextarea } = await openDocumentNoteEditor(page)
        await editTextarea.fill(editedComment)
        const putEditPromise = page.waitForResponse(
          (res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === apiPath,
          { timeout: 15_000 },
        )
        await editTextarea.press('ControlOrMeta+Enter')
        expect((await putEditPromise).status(), `PUT ${apiPath} edit`).toBe(200)

        await page.reload({ waitUntil: 'domcontentloaded' })
        expect(await readDocumentComment(request, token, kind, documentId!)).toBe(editedComment)
        expect(await readTeamNotes(request, token, kind, documentId!)).toEqual(notesBeforeEdit)

        // Cancel a Details draft with Escape -> no PUT fires, both stores retain previous values
        let documentPutCount = 0
        const onDocumentPut = (req: import('@playwright/test').Request) => {
          if (req.method() === 'PUT' && new URL(req.url()).pathname === apiPath) {
            documentPutCount += 1
          }
        }
        page.on('request', onDocumentPut)

        const { textarea: cancelTextarea } = await openDocumentNoteEditor(page)
        await cancelTextarea.fill(`Unsaved cancel draft ${suffix}`)
        await cancelTextarea.press('Escape')
        await expect(cancelTextarea).toHaveCount(0)
        expect(documentPutCount, 'cancelling Details draft must not PUT').toBe(0)
        expect(await readDocumentComment(request, token, kind, documentId!)).toBe(editedComment)
        expect(await readTeamNotes(request, token, kind, documentId!)).toEqual(notesBeforeEdit)

        page.off('request', onDocumentPut)

        // Clear Document note -> persists empty/null and leaves Team notes unchanged
        const { textarea: clearTextarea } = await openDocumentNoteEditor(page)
        await clearTextarea.fill('')
        const putClearPromise = page.waitForResponse(
          (res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === apiPath,
          { timeout: 15_000 },
        )
        await clearTextarea.press('ControlOrMeta+Enter')
        expect((await putClearPromise).status(), `PUT ${apiPath} clear`).toBe(200)

        const clearedComment = await readDocumentComment(request, token, kind, documentId!)
        expect(clearedComment === null || clearedComment === '').toBe(true)
        expect(await readTeamNotes(request, token, kind, documentId!)).toEqual(notesBeforeEdit)
      } finally {
        for (const noteId of createdNoteIds) {
          await deleteSalesEntityIfExists(request, token, '/api/sales/notes', noteId).catch(() => {})
        }
        await deleteSalesEntityIfExists(request, token, apiPath, documentId).catch(() => {})
      }
    })
  }

  test('narrow 390px viewport keeps create and detail note surfaces usable without horizontal overflow', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    let quoteId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: { currencyCode: 'USD', comments: 'Mobile **note** check' },
      })
      expect(created.status()).toBe(201)
      quoteId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      expect(quoteId).toBeTruthy()

      await page.setViewportSize({ width: 390, height: 844 })
      await login(page, 'admin')

      await page.goto('/backend/sales/documents/create?kind=quote', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Document note', { exact: true }).first()).toBeVisible({ timeout: 20_000 })
      const createDescription = page.getByText(
        'Saved with this document and editable in Details. Use Team notes for dated notes.',
      )
      await expect(createDescription).toBeVisible()
      const createDescBox = await createDescription.boundingBox()
      expect(createDescBox).not.toBeNull()
      expect(createDescBox!.x + createDescBox!.width).toBeLessThanOrEqual(392)

      await page.goto(`/backend/sales/documents/${quoteId}?kind=quote`, { waitUntil: 'domcontentloaded' })
      const teamTab = page.getByRole('button', { name: /^Team notes$/ }).first()
      await expect(teamTab).toBeVisible({ timeout: 20_000 })
      await teamTab.click()
      const teamDesc = page.getByText('Team notes keep a dated history, separate from the document note.')
      await expect(teamDesc).toBeVisible({ timeout: 10_000 })
      const teamDescBox = await teamDesc.boundingBox()
      expect(teamDescBox).not.toBeNull()
      expect(teamDescBox!.x + teamDescBox!.width).toBeLessThanOrEqual(392)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId).catch(() => {})
    }
  })
})

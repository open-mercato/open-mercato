import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { registerTestFiling } from './filingFixtures'

export const integrationMeta = { dependsOnModules: ['eudr'] }

const STATEMENTS_PATH = '/api/eudr/statements'
const SUBMISSIONS_PATH = '/api/eudr/evidence-submissions'

type SubmissionDetail = { id?: string; statementId?: string | null; statementIsDraft?: boolean; batchNumber?: string | null }

async function readSubmission(request: APIRequestContext, token: string, id: string): Promise<SubmissionDetail | undefined> {
  const response = await apiRequest(request, 'GET', `${SUBMISSIONS_PATH}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<{ items?: SubmissionDetail[] }>(response))?.items?.[0]
}

test('TC-EUDR-027 keeps draft-linked evidence editable for a submission manager without statement view', async ({ page, request }) => {
  test.slow()
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID().slice(0, 8)
  const cleanup: Array<() => Promise<unknown>> = []
  const createFixture = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token, data })
    expect(response.status(), path).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
    cleanup.unshift(() => apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, { token }))
    return id
  }
  const createLinkedEvidence = async (statementId: string) => createFixture(SUBMISSIONS_PATH, {
    supplierEntityId: randomUUID(), commodity: 'cocoa', statementId, originCountry: 'GH', batchNumber: `TC-EUDR-027-${stamp}`,
  })

  try {
    const draftStatementId = await createFixture(STATEMENTS_PATH, { title: `TC-EUDR-027 draft ${stamp}`, commodity: 'cocoa' })
    const filedStatementId = await createFixture(STATEMENTS_PATH, { title: `TC-EUDR-027 filed ${stamp}`, commodity: 'cocoa' })
    registerTestFiling(filedStatementId)
    const draftEvidenceId = await createLinkedEvidence(draftStatementId)
    const filedEvidenceId = await createLinkedEvidence(filedStatementId)
    await withClient((client) => client.query(
      "update eudr_due_diligence_statements set status = 'submitted' where id = $1 and title like 'TC-EUDR-027 %'",
      [filedStatementId],
    ))

    const actor = await createMinimalRoleUser(request, {
      label: 'eudr-submissions-only',
      features: ['eudr.submissions.view', 'eudr.submissions.manage', 'eudr.plots.view', 'eudr.plots.manage'],
    })
    cleanup.unshift(() => actor.cleanup())

    const statements = await apiRequest(request, 'GET', `${STATEMENTS_PATH}?ids=${draftStatementId}`, { token: actor.token })
    expect(statements.status()).toBe(403)
    expect((await readSubmission(request, actor.token, draftEvidenceId))?.statementIsDraft).toBe(true)
    expect((await readSubmission(request, actor.token, filedEvidenceId))?.statementIsDraft).toBe(false)

    await actor.openSession(page)
    await page.goto(`/backend/eudr/evidence-submissions/${encodeURIComponent(filedEvidenceId)}`)
    await expect(page.getByText('This evidence is read-only', { exact: false })).toBeVisible()

    await page.goto(`/backend/eudr/evidence-submissions/${encodeURIComponent(draftEvidenceId)}`)
    const batch = page.getByRole('textbox', { name: 'Batch number' })
    await expect(batch).toBeEditable()
    await expect(page.getByText('This evidence is read-only', { exact: false })).toHaveCount(0)
    await batch.fill(`TC-EUDR-027-${stamp}-edited`)
    const saved = page.waitForResponse((response) =>
      new URL(response.url()).pathname === SUBMISSIONS_PATH && response.request().method() === 'PUT',
    )
    await batch.press('Control+Enter')
    expect((await saved).status()).toBe(200)
    const after = await readSubmission(request, token, draftEvidenceId)
    expect(after?.batchNumber).toBe(`TC-EUDR-027-${stamp}-edited`)
    expect(after?.statementId).toBe(draftStatementId)
  } finally {
    for (const remove of cleanup) await remove()
  }
})

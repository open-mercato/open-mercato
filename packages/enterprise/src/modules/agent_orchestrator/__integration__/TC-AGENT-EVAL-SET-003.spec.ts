import fs from 'node:fs'
import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteAgentEvalCasesByIds } from './helpers/agentPerfFixtures'
import { createApprovedEvalCase, firstRegisteredAgentId, loginAs } from './helpers/evalReportFixtures'

/**
 * TC-AGENT-EVAL-SET-003: eval-set import and export from the agent's
 * Evaluation tab (PR #9648 gap C-8).
 * Source: spec .ai/specs/enterprise/agent-orchestrator/2026-10-21-eval-reports-and-reproducible-regression.md
 * (UI → eval-set import and export on the Evaluation tab).
 *
 * The page needs a registered agent, so every row this spec writes carries a
 * key or name unique to the run and cleanup deletes exactly those rows; other
 * specs' cases and assertions on the same agent are never touched.
 */

const ADMIN_EMAIL = 'admin@acme.com'
const ADMIN_PASSWORD = 'secret'
const EVAL_SET_FORMAT = 'open-mercato.agent-eval-set'

function uniqueSuffix(): string {
  return `${Date.now()}_${randomInt(1_000_000)}`
}

function evalSetText(agentId: string, caseKey: string, assertionKey: string, scorerKey = 'json_path_compare'): string {
  return JSON.stringify(
    {
      format: EVAL_SET_FORMAT,
      formatVersion: 1,
      agentId,
      label: 'qa-eval-set-003',
      assertions: [
        {
          key: assertionKey,
          scorerKey,
          severity: 'warn',
          title: `QA ${assertionKey}`,
          config: { path: '$.ok', operator: 'eq', value: 'true' },
        },
      ],
      cases: [{ key: caseKey, name: `QA ${caseKey}`, input: { question: `${caseKey} input` }, assertions: [{ key: assertionKey }] }],
    },
    null,
    2,
  )
}

async function deleteImportedRows(agentId: string, caseName: string, assertionKey: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from agent_eval_cases where agent_definition_id = $1 and name = $2', [agentId, caseName])
    await client.query('delete from agent_eval_assertions where applies_to = $1 and key = $2', [agentId, assertionKey])
  })
}

async function openCases(page: import('@playwright/test').Page, agentId: string): Promise<void> {
  await page.goto(`/backend/agents/${encodeURIComponent(agentId)}?tab=evaluation&section=cases`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.getByTestId('eval-set-import-trigger')).toBeVisible({ timeout: 15_000 })
}

test.describe('TC-AGENT-EVAL-SET-003: eval-set import and export on the Evaluation tab', () => {
  test('imports a pasted eval-set file as approved cases and shows them in the case list', async ({ page, request }) => {
    const token = await getAuthToken(request, ADMIN_EMAIL, ADMIN_PASSWORD)
    const agentId = await firstRegisteredAgentId(request, token)
    const suffix = uniqueSuffix()
    const caseKey = `qa_set_003_case_${suffix}`
    const assertionKey = `qa_set_003_assert_${suffix}`
    const caseName = `QA ${caseKey}`
    try {
      await loginAs(page, ADMIN_EMAIL, ADMIN_PASSWORD)
      await openCases(page, agentId)
      await page.getByTestId('eval-set-import-trigger').click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await dialog.getByRole('textbox').fill(evalSetText(agentId, caseKey, assertionKey))
      await dialog.getByRole('checkbox').check()
      await dialog.getByTestId('eval-set-import-submit').click()
      await expect(dialog).toBeHidden({ timeout: 15_000 })
      const row = page.getByRole('row', { name: new RegExp(caseName) })
      await expect(row).toBeVisible({ timeout: 15_000 })
      await expect(row).toContainText(/Approved/i)
    } finally {
      await deleteImportedRows(agentId, caseName, assertionKey)
    }
  })

  test('refuses a file for another agent and lists the issues of an invalid file', async ({ page, request }) => {
    const token = await getAuthToken(request, ADMIN_EMAIL, ADMIN_PASSWORD)
    const agentId = await firstRegisteredAgentId(request, token)
    const suffix = uniqueSuffix()
    const caseKey = `qa_set_003_bad_${suffix}`
    const assertionKey = `qa_set_003_bad_assert_${suffix}`
    try {
      await loginAs(page, ADMIN_EMAIL, ADMIN_PASSWORD)
      await openCases(page, agentId)
      await page.getByTestId('eval-set-import-trigger').click()
      const dialog = page.getByRole('dialog')
      const textbox = dialog.getByRole('textbox')

      await page.evaluate(() => {
        const readFile = File.prototype.text
        File.prototype.text = function () {
          File.prototype.text = readFile
          return new Promise<string>((resolve, reject) => {
            window.addEventListener('qa-release-eval-set-read', () => {
              void readFile.call(this).then(resolve, reject)
            }, { once: true })
          })
        }
      })
      await textbox.fill(evalSetText(`qa_pasted_agent_${suffix}`, caseKey, assertionKey))
      const submit = dialog.getByTestId('eval-set-import-submit')
      await expect(submit).toBeEnabled()
      await dialog.locator('input[type="file"]').setInputFiles({
        name: 'other-agent.json',
        mimeType: 'application/json',
        buffer: Buffer.from(evalSetText(`qa_other_agent_${suffix}`, caseKey, assertionKey)),
      })
      await expect(submit).toBeDisabled()
      await textbox.press('ControlOrMeta+Enter')
      await expect(dialog.getByTestId('eval-set-import-error')).toBeHidden()
      await page.evaluate(() => window.dispatchEvent(new Event('qa-release-eval-set-read')))
      await expect(dialog.getByTestId('eval-set-import-file-name')).toHaveText('other-agent.json')
      await submit.click()
      await expect(dialog.getByTestId('eval-set-import-error')).toContainText(`qa_other_agent_${suffix}`)
      await dialog.getByRole('button', { name: /remove file/i }).click()

      await textbox.fill(evalSetText(agentId, caseKey, assertionKey, 'qa_no_such_scorer'))
      await textbox.press('ControlOrMeta+Enter')
      const error = dialog.getByTestId('eval-set-import-error')
      await expect(error).toContainText('assertions.0', { timeout: 15_000 })
      await expect(dialog).toBeVisible()

      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    } finally {
      await deleteImportedRows(agentId, `QA ${caseKey}`, assertionKey)
    }
  })

  test('shows an import conflict after a case is edited following export', async ({ page, request }) => {
    const token = await getAuthToken(request, ADMIN_EMAIL, ADMIN_PASSWORD)
    const agentId = await firstRegisteredAgentId(request, token)
    const caseName = `QA eval-set-003 concurrency ${uniqueSuffix()}`
    const caseId = await createApprovedEvalCase(request, token, agentId, caseName)
    try {
      const exported = await apiRequest(
        request, 'GET', `/api/agent_orchestrator/eval-sets/current/export?agentDefinitionId=${encodeURIComponent(agentId)}&includeCaseVersions=true`, { token },
      )
      expect(exported.status(), await exported.text()).toBe(200)
      const file = await exported.json() as { cases: Array<{ key: string; updatedAt?: string }> }
      const editedCase = file.cases.find((entry) => entry.key === caseId)
      expect(editedCase?.updatedAt).toBeTruthy()
      expect(editedCase).toBeDefined()

      const response = await apiRequest(request, 'PUT', '/api/agent_orchestrator/eval-cases', {
        token,
        data: { id: caseId, expected: { changedAfterExport: true } },
        headers: buildOptimisticLockHeader(editedCase?.updatedAt),
      })
      expect(response.status(), await response.text()).toBe(200)
      await loginAs(page, ADMIN_EMAIL, ADMIN_PASSWORD)
      await openCases(page, agentId)
      await page.getByTestId('eval-set-import-trigger').click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox').fill(JSON.stringify({ ...file, cases: [editedCase] }))
      const refused = page.waitForResponse((response) =>
        response.request().method() === 'POST' && response.url().endsWith('/api/agent_orchestrator/eval-sets/import'),
      )
      await dialog.getByTestId('eval-set-import-submit').click()
      expect((await refused).status()).toBe(409)
      await expect(dialog.getByTestId('eval-set-import-error')).toContainText(caseId)
      await expect(dialog).toBeVisible()
    } finally {
      await deleteAgentEvalCasesByIds([caseId])
    }
  })

  test('downloads the current eval set as a JSON file', async ({ page, request }) => {
    const token = await getAuthToken(request, ADMIN_EMAIL, ADMIN_PASSWORD)
    const agentId = await firstRegisteredAgentId(request, token)
    const caseName = `QA eval-set-003 export ${uniqueSuffix()}`
    const caseId = await createApprovedEvalCase(request, token, agentId, caseName)
    try {
      await loginAs(page, ADMIN_EMAIL, ADMIN_PASSWORD)
      await openCases(page, agentId)
      await page.getByTestId('eval-set-export-trigger').click()
      const downloadPromise = page.waitForEvent('download')
      await page.getByRole('option', { name: /JSON/ }).click()
      const download = await downloadPromise
      expect(download.suggestedFilename()).toMatch(/^eval-set-.*\.json$/)
      const filePath = await download.path()
      const exported = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        format?: string
        agentId?: string
        cases?: Array<{ key?: string; name?: string; updatedAt?: string }>
      }
      expect(exported.format).toBe(EVAL_SET_FORMAT)
      expect(exported.agentId).toBe(agentId)
      expect(exported.cases?.find((entry) => entry.key === caseId)?.updatedAt).toBeTruthy()
    } finally {
      await deleteAgentEvalCasesByIds([caseId])
    }
  })
})

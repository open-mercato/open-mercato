import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'

export const integrationMeta = { dependsOnModules: ['customers'] }

const PIPELINES_PATH = '/api/customers/pipelines'
const STAGES_PATH = '/api/customers/pipeline-stages'

test.describe('TC-CRM-11089: Kanban New stage dialog submits from focused color swatch', () => {
  test('submits once via Ctrl+Enter from a focused Pink swatch, keeps Enter/Space selecting color, and cancels on Escape', async ({ page, request, baseURL }) => {
    const stamp = Date.now()
    const token = await getAuthToken(request, 'admin')
    let pipelineId: string | null = null
    const stageIds: string[] = []
    let testError: unknown = null

    try {
      const pipelineName = `QA 11089 Pipeline ${stamp}`
      pipelineId = await createPipelineFixture(request, token, { name: pipelineName })
      const seedStageId = await createPipelineStageFixture(request, token, {
        pipelineId,
        label: `Initial Stage ${stamp}`,
        order: 0,
      })
      stageIds.push(seedStageId)

      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto('/backend/customers/deals/pipeline', {
        waitUntil: 'domcontentloaded',
      })
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })
      const newStageButton = page.getByRole('button', { name: 'New stage', exact: true }).first()
      await expect(newStageButton).toBeEnabled({ timeout: 15_000 })
      const pipelineSwitcher = page.getByRole('combobox').first()
      if (await pipelineSwitcher.isVisible().catch(() => false)) {
        await pipelineSwitcher.click()
        await page.getByRole('option', { name: pipelineName, exact: true }).click()
      }
      await expect(page.getByText(`Initial Stage ${stamp}`)).toBeVisible({ timeout: 15_000 })
      await expect(newStageButton).toBeVisible({ timeout: 10_000 })

      // Verify Escape cancels without sending a create request
      let createCount = 0
      const createdBodies: Array<Record<string, unknown>> = []
      page.on('request', (req) => {
        if (req.method() === 'POST' && new URL(req.url()).pathname === STAGES_PATH) {
          createCount += 1
          try {
            createdBodies.push(req.postDataJSON() as Record<string, unknown>)
          } catch {
            // ignore non-JSON
          }
        }
      })

      await newStageButton.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible({ timeout: 5_000 })
      await dialog.locator('[data-crud-field-id="label"] input').fill(`Cancelled Stage ${stamp}`)
      await dialog.getByRole('button', { name: 'Pink', exact: true }).click()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      expect(createCount).toBe(0)

      // Open again, enter valid name, select Pink via keyboard, keep focus on Pink swatch, and press Ctrl+Enter
      const createdStageName = `Pink Swatch Stage ${stamp}`
      await newStageButton.click()
      await expect(dialog).toBeVisible({ timeout: 5_000 })
      await dialog.locator('[data-crud-field-id="label"] input').fill(createdStageName)

      const greenSwatch = dialog.getByRole('button', { name: 'Green', exact: true })
      const pinkSwatch = dialog.getByRole('button', { name: 'Pink', exact: true })

      // Plain Enter / Space on a swatch selects the color without submitting
      await greenSwatch.focus()
      await page.keyboard.press('Enter')
      await expect(greenSwatch).toHaveAttribute('aria-pressed', 'true')
      expect(createCount).toBe(0)

      await pinkSwatch.focus()
      await page.keyboard.press('Space')
      await expect(pinkSwatch).toHaveAttribute('aria-pressed', 'true')
      await expect(pinkSwatch).toBeFocused()
      expect(createCount).toBe(0)

      const createResponsePromise = page.waitForResponse(
        (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === STAGES_PATH,
        { timeout: 10_000 },
      )
      await page.keyboard.press('Control+Enter')
      const createResponse = await createResponsePromise
      expect(createResponse.ok(), `Stage creation failed: ${createResponse.status()}`).toBeTruthy()
      const createResult = await readJsonSafe<{ id?: unknown; stage?: { id?: unknown } }>(
        await createResponse.text(),
        null,
      )
      const createdStageId = expectId(createResult?.id ?? createResult?.stage?.id, 'Created pipeline stage id')
      stageIds.push(createdStageId)

      await expect(dialog).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByText(createdStageName)).toBeVisible({ timeout: 10_000 })
      expect(createCount).toBe(1)
      expect(createdBodies[0]).toMatchObject({
        pipelineId,
        label: createdStageName,
        color: 'pink',
      })
    } catch (error) {
      testError = error
      throw error
    } finally {
      const cleanupErrors: unknown[] = []
      for (const stageId of [...stageIds].reverse()) {
        try {
          await deleteEntityByBody(request, token, STAGES_PATH, stageId)
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
      if (pipelineId) {
        try {
          await deleteEntityByBody(request, token, PIPELINES_PATH, pipelineId)
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
      if (cleanupErrors.length > 0 && !testError) {
        throw new AggregateError(cleanupErrors, 'Failed to clean up TC-CRM-11089 fixtures')
      }
    }
  })
})

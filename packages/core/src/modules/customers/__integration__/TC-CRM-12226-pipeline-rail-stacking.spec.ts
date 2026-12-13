import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'

test.use({ viewport: { width: 1440, height: 720 } })

test('the sticky top bar stays clickable above both pipeline scroll rails', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const name = `QA pipeline rails ${Date.now()}`
  let companyId: string | null = null
  let pipelineId: string | null = null
  let stageId: string | null = null
  const dealIds: string[] = []

  try {
    companyId = await createCompanyFixture(request, token, name)
    pipelineId = await createPipelineFixture(request, token, { name, isDefault: false })
    stageId = await createPipelineStageFixture(request, token, { pipelineId, label: 'QA rail stage' })
    for (let index = 0; index < 8; index += 1) {
      dealIds.push(await createDealFixture(request, token, {
        title: `${name} deal ${index}`,
        companyIds: [companyId],
        pipelineId,
        pipelineStageId: stageId,
      }))
    }

    await login(page, 'admin')
    await page.goto(`/backend/customers/deals/pipeline?pipelineId=${encodeURIComponent(pipelineId)}`)
    await expect(page.getByLabel(`Deal: ${name} deal 7`, { exact: true })).toBeVisible()

    const topBar = page.getByTestId('appshell-sticky-top').locator('header')
    const scrollArrows = page.getByRole('button', { name: /^Scroll to (previous|next) stage$/ })
    await expect(scrollArrows).toHaveCount(2)
    const topBarHeight = await topBar.evaluate((header) => header.getBoundingClientRect().height)

    await scrollArrows.first().evaluate((arrow, headerHeight) => {
      const bounds = arrow.getBoundingClientRect()
      window.scrollBy({ top: bounds.top + bounds.height / 2 - headerHeight / 2, behavior: 'instant' })
    }, topBarHeight)

    await expect.poll(() => scrollArrows.evaluateAll((arrows) => arrows.map((arrow) => {
      const { x, y, width, height } = arrow.getBoundingClientRect()
      const hitStack = document.elementsFromPoint(x + width / 2, y + height / 2)
      return {
        arrowOverlapsHeader: hitStack.includes(arrow),
        headerReceivesPointer: Boolean(hitStack[0]?.closest('[data-testid="appshell-sticky-top"] header')),
      }
    }))).toEqual([
      { arrowOverlapsHeader: true, headerReceivesPointer: true },
      { arrowOverlapsHeader: true, headerReceivesPointer: true },
    ])

    await page.getByTestId('profile-dropdown-trigger').click()
    await expect(page.getByTestId('profile-dropdown')).toBeVisible()
  } finally {
    for (const dealId of dealIds) {
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    }
    await deleteEntityIfExists(request, token, '/api/customers/pipeline-stages', stageId)
    await deleteEntityIfExists(request, token, '/api/customers/pipelines', pipelineId)
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
  }
})

import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteIngestedPhoneCallFixture,
  ingestPhoneCallFixture,
  recordTranscriptFixture,
} from './helpers/phoneCallsFixtures'

/**
 * TC-PHONE-HUB-012 — `/backend/phone_calls/[id]` renders the call header and its participants,
 * shows the transcript only to a user holding `phone_calls.transcript.view`, and an unknown id
 * renders the not-found state rather than an error.
 *
 * The employee role gets `phone_calls.view` by default but not the transcript feature, so it
 * stands for the reader who may see the call and must not see what was said.
 */
test.describe('TC-PHONE-HUB-012: phone call detail page', () => {
  test('renders header, participants and a feature-gated transcript', async ({ page, browser, request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const externalCallId = `qa-phone-hub-012-${stamp}`
    const transcriptLine = `Transcript line ${stamp}`
    let ingestedId: string | null = null
    let scope: ReturnType<typeof getTokenScope> | null = null

    try {
      scope = getTokenScope(await getAuthToken(request))
      const ingested = await ingestPhoneCallFixture(scope, {
        providerKey: `qa-page-${stamp}`,
        externalCallId,
        direction: 'web',
        status: 'completed',
        participants: [
          { role: 'caller', displayName: `Visitor ${stamp}` },
          { role: 'agent', displayName: `Voice agent ${stamp}` },
        ],
        startedAt: new Date('2026-03-10T09:00:00Z'),
        durationSeconds: 65,
        rawPayload: { source: 'TC-PHONE-HUB-012' },
      })
      ingestedId = ingested.phoneCallId
      await recordTranscriptFixture(scope, {
        phoneCallId: ingestedId,
        providerKey: `qa-page-${stamp}`,
        segments: [
          { role: 'agent', startSec: 0, text: transcriptLine },
          { role: 'caller', startSec: 4, text: 'Thank you' },
        ],
      })

      await login(page, 'admin')
      await page.goto(`/backend/phone_calls/${ingestedId}`)

      await expect(page.getByRole('heading', { name: externalCallId })).toBeVisible()
      await expect(page.getByTestId('phone-call-direction')).toContainText('Web')
      await expect(page.getByTestId('phone-call-provider')).toContainText(`qa-page-${stamp}`)
      await expect(page.getByTestId('phone-call-duration')).toContainText('1:05')

      const participants = page.getByTestId('phone-call-participant')
      await expect(participants).toHaveCount(2)
      await expect(page.getByTestId('phone-call-participants')).toContainText(`Visitor ${stamp}`)
      await expect(page.getByTestId('phone-call-participants')).toContainText(`Voice agent ${stamp}`)

      await expect(page.getByTestId('phone-call-transcript-segment')).toHaveCount(2)
      await expect(page.getByTestId('phone-call-transcript')).toContainText(transcriptLine)
      await expect(page.getByTestId('phone-call-transcript-erase')).toBeVisible()

      await page.goto(`/backend/phone_calls/${randomUUID()}`)
      await expect(page.getByText('Phone call not found')).toBeVisible()
      await expect(page.getByRole('link', { name: 'Back to phone calls' })).toBeVisible()

      const employeeContext = await browser.newContext()
      try {
        const employeePage = await employeeContext.newPage()
        await login(employeePage, 'employee')
        await employeePage.goto(`/backend/phone_calls/${ingestedId}`)
        await expect(employeePage.getByRole('heading', { name: externalCallId })).toBeVisible()
        await expect(employeePage.getByTestId('phone-call-transcript-denied')).toBeVisible()
        await expect(employeePage.getByText(transcriptLine)).toHaveCount(0)
        await expect(employeePage.getByTestId('phone-call-transcript-erase')).toHaveCount(0)
      } finally {
        await employeeContext.close()
      }
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, ingestedId)
    }
  })
})

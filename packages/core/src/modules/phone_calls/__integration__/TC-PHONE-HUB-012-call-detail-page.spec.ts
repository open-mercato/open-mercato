import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteIngestedPhoneCallFixture, ingestPhoneCallFixture } from './helpers/phoneCallsFixtures'

/**
 * TC-PHONE-HUB-012 — `/backend/phone_calls/[id]` renders the call header and its participants,
 * and an unknown id renders the not-found state rather than an error.
 */
test.describe('TC-PHONE-HUB-012: phone call detail page', () => {
  test('renders the header and participants of an ingested call', async ({ page, request }) => {
    test.setTimeout(120_000)

    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const externalCallId = `qa-phone-hub-012-${stamp}`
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

      await page.goto(`/backend/phone_calls/${randomUUID()}`)
      await expect(page.getByText('Phone call not found')).toBeVisible()
      await expect(page.getByRole('link', { name: 'Back to phone calls' })).toBeVisible()
    } finally {
      if (scope) await deleteIngestedPhoneCallFixture(scope, ingestedId)
    }
  })
})

import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withInteractionPrivacyFixture } from '@open-mercato/core/helpers/integration/interactionFixtures'

const meetingAt = '2025-03-01T10:00:00.000Z'
const privateEmailAt = '2025-03-03T10:00:00.000Z'

test.describe('TC-CRM-7700: last contact respects email privacy', () => {
  test('a private email outranks an older meeting only for its owner and current conversation readers', async ({ request }) => {
    await withInteractionPrivacyFixture(request, {}, async ({ owner, personId, createContact, expectContact }) => {
      const setShare = async (shared: boolean) => {
        const response = await apiRequest(request, 'PUT', `/api/customers/people/${personId}/email-share`, {
          token: owner.token, data: { shared },
        })
        expect(response.status()).toBe(200)
      }

      await createContact('email', privateEmailAt)
      await expectContact('owner', privateEmailAt)
      await expectContact('coworker', null)

      await createContact('meeting', meetingAt)
      await Promise.all([
        expectContact('coworker', meetingAt),
        expectContact('superadmin', meetingAt),
        expectContact('apiKey', meetingAt),
      ])

      try {
        await setShare(true)
        await Promise.all([expectContact('coworker', privateEmailAt), expectContact('apiKey', meetingAt)])
      } finally {
        await setShare(false)
      }
      await expectContact('coworker', meetingAt)
      await expectContact('owner', privateEmailAt)
    })
  })
})

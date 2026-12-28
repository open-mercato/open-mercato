import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { composeMessageWithToken, deleteMessageIfExists } from './helpers'
import { useRaisedExternalEmailBudget } from './scheduledSendFixtures'

const scenarios = [
  { inheritedVisibility: false, hasEmailFeature: true },
  { inheritedVisibility: true, hasEmailFeature: true },
  { inheritedVisibility: false, hasEmailFeature: false },
  { inheritedVisibility: true, hasEmailFeature: false },
]

test.describe('TC-MSG-DRAFT-EMAIL-001: public draft send permissions', () => {
  useRaisedExternalEmailBudget()

  for (const { inheritedVisibility, hasEmailFeature } of scenarios) {
    test(`public draft send (messages.email: ${hasEmailFeature}, inherited: ${inheritedVisibility})`, async ({ request }) => {
      const adminToken = await getAuthToken(request, 'admin')
      const { organizationId } = getTokenContext(adminToken)
      const stamp = randomUUID()
      const roleName = `qa-draft-email-${stamp}`
      const email = `qa-draft-email-${stamp}@example.test`
      const password = 'QaDraftEmail1!'
      let roleId: string | null = null
      let userId: string | null = null
      let actorToken: string | null = null
      let draftId: string | null = null

      try {
        roleId = await createRoleFixture(request, adminToken, { name: roleName })
        const features = ['messages.compose', 'messages.view']
        if (hasEmailFeature) features.push('messages.email')
        await setRoleAclFeatures(request, adminToken, { roleId, features, organizations: [organizationId] })
        userId = await createUserFixture(request, adminToken, {
          email, password, organizationId, roles: [roleName],
        })
        actorToken = await getAuthToken(request, email, password)
        draftId = await composeMessageWithToken(request, actorToken, {
          visibility: 'internal', isDraft: true, recipients: [{ userId }],
          subject: `Draft permission ${stamp}`, body: 'Permission regression',
        })
        const path = `/api/messages/${draftId}`
        const publicFields = { visibility: 'public', externalEmail: `recipient-${stamp}@example.test` }

        if (inheritedVisibility) {
          const edit = await apiRequest(request, 'PATCH', path, { token: actorToken, data: publicFields })
          expect(edit.status()).toBe(200)
        }

        const sendInput = { isDraft: false, ...(inheritedVisibility ? {} : publicFields) }
        const response = await apiRequest(request, 'PATCH', path, { token: actorToken, data: sendInput })
        expect(response.status()).toBe(hasEmailFeature ? 200 : 403)
        const saved = await apiRequest(request, 'GET', `${path}?skipMarkRead=1`, { token: actorToken })
        expect(saved.status()).toBe(200)
        expect(await readJsonSafe<{ isDraft: boolean; visibility: string }>(saved)).toMatchObject({
          isDraft: !hasEmailFeature,
          visibility: hasEmailFeature || inheritedVisibility ? 'public' : 'internal',
        })
      } finally {
        if (actorToken) await deleteMessageIfExists(request, actorToken, draftId)
        await deleteUserIfExists(request, adminToken, userId)
        await deleteRoleIfExists(request, adminToken, roleId)
      }
    })
  }
})

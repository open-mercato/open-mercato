import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { composeMessageWithToken, decodeJwtSubject, deleteMessageIfExists } from './helpers'
import { isSchedulingAvailable, QA_RECIPIENTS, scheduledAtInMinutes } from './scheduledSendFixtures'

export const integrationMeta = { dependsOnModules: ['audit_logs'] }

type DraftDetail = {
  updatedAt: string
  status: string
  scheduledAt: string | null
  senderChannelId: string | null
  externalEmail: string | null
  emailSendSeparately: boolean
  externalParticipants: Array<{ email: string; role: string; deliveryStatus: string | null }>
}

test('TC-API-MSG-14418 restores scheduled addressees on undo and clears the schedule on Save draft', async ({ request }) => {
  skipIfUndoTestsDisabled()
  const token = await getAuthToken(request, 'admin')
  test.skip(!(await isSchedulingAvailable(request, token)), 'scheduler module is not enabled')
  const scheduledAt = scheduledAtInMinutes(120)
  const [original, edited] = QA_RECIPIENTS
  let messageId: string | null = null
  const readDetail = async () => {
    const response = await apiRequest(request, 'GET', `/api/messages/${messageId}`, { token })
    expect(response.status()).toBe(200)
    const detail = await readJsonSafe<DraftDetail>(response)
    expect(detail?.updatedAt).toBeTruthy()
    return detail!
  }
  const patch = (detail: DraftDetail, data: Record<string, unknown>) => apiRequest(
    request, 'PATCH', `/api/messages/${messageId}`, {
      token, data, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: detail.updatedAt },
    },
  )

  try {
    messageId = await composeMessageWithToken(request, token, {
      visibility: 'public',
      externalEmails: [original],
      recipients: [],
      subject: `QA scheduled draft ${randomUUID()}`,
      body: 'Scheduled body',
      scheduledAt,
    })
    const initial = await readDetail()
    expect(initial.status).toBe('scheduled')
    const edit = await patch(initial, { externalEmails: [edited], sendSeparately: true })
    expect(edit.status()).toBe(200)
    expect(await readDetail()).toMatchObject({
      externalEmail: edited,
      externalParticipants: [{ email: edited, role: 'to' }],
      emailSendSeparately: true,
      scheduledAt,
    })
    const operation = expectOperation(edit, 'edit scheduled recipients')
    await undoOk(request, token, operation.undoToken, 'edit scheduled recipients')
    const restored = await readDetail()
    expect(restored).toMatchObject({
      externalEmail: original,
      externalParticipants: [{ email: original, role: 'to', deliveryStatus: null }],
      emailSendSeparately: false,
      status: 'scheduled',
      scheduledAt,
    })
    expect((await patch(restored, { body: '' })).status()).toBe(422)
    expect((await patch(restored, { externalEmails: [] })).status()).toBe(422)
    const internalUserId = decodeJwtSubject(await getAuthToken(request, 'employee'))
    const internal = await patch(restored, {
      visibility: 'internal', recipients: [{ userId: internalUserId, type: 'to' }], sendViaEmail: true, scheduledAt,
    })
    expect(internal.status()).toBe(200)
    expect(await readDetail()).toMatchObject({
      visibility: 'internal', status: 'scheduled', externalEmail: null, externalParticipants: [],
      recipients: [{ userId: internalUserId }],
    })
    await undoOk(request, token, expectOperation(internal, 'change to internal').undoToken, 'change to internal')
    const publicAgain = await readDetail()
    expect(publicAgain).toMatchObject({ visibility: 'public', externalEmail: original, recipients: [] })
    const saved = await patch(publicAgain, { externalEmails: [], body: '', scheduledAt: null, senderChannelId: null })
    expect(saved.status()).toBe(200)
    expect(await readDetail()).toMatchObject({
      status: 'draft',
      scheduledAt: null,
      senderChannelId: null,
      externalEmail: null,
      externalParticipants: [],
    })
  } finally {
    await deleteMessageIfExists(request, token, messageId)
  }
})

import { expect, test, type APIRequestContext } from '@playwright/test'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  OWNER_ACCESS_FEATURES,
  ownerPolicyRequest,
  readAttachmentRowInDb,
  withAttachmentOwnerFixture,
  type AttachmentOwnerFixture,
} from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { composeMessageWithToken, deleteMessageIfExists } from './helpers'

export const integrationMeta = { dependsOnModules: ['attachments', 'documents'] }

type MessageAttachments = { attachments?: Array<{ id: string }> }
type Contender = { token: string; draft: string }

const ATTACHMENT_ACCESS_DENIED = 'You cannot attach one or more of these files.'
const MESSAGE_FEATURES = ['messages.view', 'messages.compose', 'messages.attach_files']

async function draftFor(
  request: APIRequestContext, fixture: AttachmentOwnerFixture, token: string, recipientId: string, label: string, drafts: Contender[],
): Promise<Contender> {
  const draft = await composeMessageWithToken(request, token, {
    isDraft: true,
    recipients: [{ userId: recipientId, type: 'to' }],
    subject: `${fixture.prefix}-${label}`,
    body: 'Draft body',
  })
  const contender = { token, draft }
  drafts.push(contender)
  return contender
}

function link(contender: Contender, attachmentId: string) {
  return ownerPolicyRequest('POST', `/api/messages/${contender.draft}/attachments`, contender.token, { attachmentIds: [attachmentId] })
}

async function linkedIds(contender: Contender): Promise<string[]> {
  const response = await ownerPolicyRequest<MessageAttachments>('GET', `/api/messages/${contender.draft}/attachments`, contender.token)
  expect(response.status).toBe(200)
  return response.body?.attachments?.map((item) => item.id) ?? []
}

/**
 * TC-API-MSG-ATTACH-OWNER-003: concurrent linking preserves the source and grants
 * each authorized editor a single independent draft copy. A user without edit
 * access is refused regardless of request order. Each retry keeps the original
 * copy ID.
 */
test.describe('TC-API-MSG-ATTACH-OWNER-003: concurrent message links of a protected file', () => {
  test('an allowed and a denied contender race for the same file', async ({ request }) => {
    test.slow()
    await withAttachmentOwnerFixture(request, async (fixture) => {
      await setRoleAclFeatures(request, fixture.admin, {
        roleId: fixture.roleId,
        features: [...OWNER_ACCESS_FEATURES, ...MESSAGE_FEATURES],
      })
      const editable = await fixture.document('race-editable')
      await fixture.share(editable, 'editor')
      const file = await fixture.upload(editable, 'race-mixed')
      const before = await readAttachmentRowInDb(file)
      const drafts: Contender[] = []

      try {
        const editor = await draftFor(request, fixture, await fixture.recipient.refreshToken(), fixture.unshared.id, 'race-editor', drafts)
        const denied = await draftFor(request, fixture, await fixture.unshared.refreshToken(), fixture.recipient.id, 'race-denied', drafts)

        const [editorLink, deniedLink] = await Promise.all([link(editor, file), link(denied, file)])
        expect(editorLink.status, 'the editor links the file').toBe(200)
        expect(deniedLink.status, 'the user who cannot edit the document is refused').toBe(403)
        expect(deniedLink.body?.error, 'the refusal names the attachment owner policy').toBe(ATTACHMENT_ACCESS_DENIED)
        expect(await readAttachmentRowInDb(file), 'the document attachment is unchanged').toEqual(before)
        const copies = await linkedIds(editor)
        expect(copies).toHaveLength(1)
        expect(copies[0]).not.toBe(file)
        expect(await linkedIds(denied)).toEqual([])

        const [editorRetry, deniedRetry] = await Promise.all([link(editor, file), link(denied, file)])
        expect(editorRetry.status, 'relinking an already linked file is a no-op').toBe(200)
        expect(deniedRetry.status, 'the refusal repeats').toBe(403)
        expect(deniedRetry.body?.error, 'the refusal names the attachment owner policy').toBe(ATTACHMENT_ACCESS_DENIED)
        expect(await readAttachmentRowInDb(file)).toEqual(before)
        expect(await linkedIds(editor)).toEqual(copies)
        expect(await linkedIds(denied)).toEqual([])
      } finally {
        for (const contender of drafts) await deleteMessageIfExists(request, contender.token, contender.draft)
      }
    })
  })

  test('two document editors can concurrently link independent copies', async ({ request }) => {
    test.slow()
    await withAttachmentOwnerFixture(request, async (fixture) => {
      await setRoleAclFeatures(request, fixture.admin, {
        roleId: fixture.roleId,
        features: [...OWNER_ACCESS_FEATURES, ...MESSAGE_FEATURES],
      })
      const editable = await fixture.document('race-allowed')
      await fixture.share(editable, 'editor')
      const file = await fixture.upload(editable, 'race-allowed')
      const before = await readAttachmentRowInDb(file)
      const drafts: Contender[] = []

      try {
        const editor = await draftFor(request, fixture, await fixture.recipient.refreshToken(), fixture.unshared.id, 'race-editor', drafts)
        const owner = await draftFor(request, fixture, fixture.admin, fixture.recipient.id, 'race-owner', drafts)

        const [editorLink, ownerLink] = await Promise.all([link(editor, file), link(owner, file)])
        expect([editorLink.status, ownerLink.status]).toEqual([200, 200])
        expect(await readAttachmentRowInDb(file)).toEqual(before)
        const [editorCopies, ownerCopies] = await Promise.all([linkedIds(editor), linkedIds(owner)])
        expect(editorCopies).toHaveLength(1)
        expect(ownerCopies).toHaveLength(1)
        expect(new Set([file, editorCopies[0], ownerCopies[0]]).size).toBe(3)

        const [editorRetry, ownerRetry] = await Promise.all([link(editor, file), link(owner, file)])
        expect([editorRetry.status, ownerRetry.status]).toEqual([200, 200])
        expect(await readAttachmentRowInDb(file)).toEqual(before)
        expect(await linkedIds(editor)).toEqual(editorCopies)
        expect(await linkedIds(owner)).toEqual(ownerCopies)
      } finally {
        for (const contender of drafts) await deleteMessageIfExists(request, contender.token, contender.draft)
      }
    })
  })
})

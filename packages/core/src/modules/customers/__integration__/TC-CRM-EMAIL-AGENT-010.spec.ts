import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists, isChannelSeedingAvailable, purgeSeededInboundMessage, seedConnectedChannel, seedInboundMessage,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createPersonWithEmail, drainAndListEmailInteractions } from './helpers/inboundEmail'

export const integrationMeta = {
  dependsOnModules: ['ai_assistant', 'communication_channels'],
  description: 'CRM agent mailbox ownership, draft evidence and a stop on a newer reply',
}

test('TC-CRM-EMAIL-AGENT-010: preview a response in a personal mailbox and stop after a reply', async ({ request }) => {
  test.slow()
  const admin = await getAuthToken(request, 'admin')
  test.skip(!await isChannelSeedingAvailable(request, admin), 'Requires the isolated test channel provider')
  const scope = getTokenScope(admin)
  const stamp = randomUUID()
  const sender = `mailbox-${stamp}@example.com`
  const recipient = `inquiry-${stamp}@example.com`
  const role = `CRM email agent ${stamp}`
  const users: string[] = []
  const messages: Awaited<ReturnType<typeof seedInboundMessage>>[] = []
  let roleId: string | null = null
  let personId: string | null = null
  let channelId: string | null = null
  let owner: string | null = null
  const operator = async (label: string) => {
    const email = `${label}-${stamp}@example.com`
    const password = `Test!${randomUUID()}8`
    users.push(await createUserFixture(request, admin, {
      email, password, name: label, roles: [role], organizationId: scope.organizationId,
    }))
    return getAuthToken(request, email, password)
  }
  const read = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await apiRequest(request, 'POST', '/api/ai_assistant/tools/execute', {
      token, data: { toolName: `customers.${name}`, args },
    })
    expect(response.status(), name).toBe(200)
    const result = await readJsonSafe<{ success: boolean; result: unknown }>(response)
    expect(result?.success, name).toBe(true)
    return result?.result
  }
  try {
    roleId = await createRoleFixture(request, admin, { name: role, tenantId: scope.tenantId })
    await setRoleAclFeatures(request, admin, {
      roleId, organizations: [scope.organizationId],
      features: ['ai_assistant.view', 'customers.people.view', 'customers.interactions.view',
        'customers.email.compose', 'communication_channels.connect_user_channel'],
    })
    owner = await operator('owner')
    const colleague = await operator('colleague')
    personId = await createPersonWithEmail(request, admin, {
      firstName: 'Alex', lastName: stamp, displayName: `Alex ${stamp}`, primaryEmail: recipient,
    })
    channelId = await seedConnectedChannel(request, owner, { displayName: role, externalIdentifier: sender })
    expect(await read(owner, 'list_sender_mailboxes')).toMatchObject({
      items: [{ userChannelId: channelId, address: sender, isActive: true }],
    })
    expect(await read(colleague, 'list_sender_mailboxes')).toEqual({ items: [] })
    const target = { personId, userChannelId: channelId }
    expect(await read(colleague, 'check_outreach_eligibility', target)).toMatchObject({ eligible: false })
    expect(await read(owner, 'check_outreach_eligibility', target)).toMatchObject({
      eligible: true, recipient, senderGeneration: expect.stringMatching(/^\d+$/),
    })

    const messageThreadId = randomUUID()
    const inbound = { channelId, from: recipient, to: [sender], messageThreadId, subject: 'Initial inquiry' }
    const original = await seedInboundMessage(request, owner, {
      ...inbound, bodyText: 'Please arrange a call.', messageId: `<first-${stamp}@example.com>`,
    })
    messages.push(original)
    expect(await drainAndListEmailInteractions(request, owner, personId, { expectedMin: 1 })).toHaveLength(1)
    expect(await read(owner, 'list_email_threads', { personId })).toMatchObject({
      untrustedContent: true,
      threads: [{ messages: [{ messageId: original.messageId, direction: 'inbound', fromEmail: recipient }] }],
    })
    const draft = { ...target, parentMessageId: original.messageId, subject: 'Re: Inquiry', body: 'Does Monday work?' }
    const preview = await read(owner, 'preview_email', draft)
    expect(preview).toMatchObject({
      eligible: true, senderAddress: sender, sendInput: { ...draft, recipient, proposalId: expect.any(String) },
    })
    const reply = await seedInboundMessage(request, owner, {
      ...inbound, bodyText: 'I just booked the call.', messageId: `<second-${stamp}@example.com>`,
    })
    messages.push(reply)
    expect(await drainAndListEmailInteractions(request, owner, personId, { expectedMin: 2 })).toHaveLength(2)
    expect(await read(owner, 'preview_email', draft)).toMatchObject({ eligible: false, reasonCode: 'REPLY_RECEIVED' })
  } finally {
    for (const message of messages.reverse()) await purgeSeededInboundMessage(request, owner, channelId, message)
    await deleteChannelIfExists(request, owner, channelId)
    await deletePersonIfExists(request, admin, personId)
    for (const id of users) await deleteUserIfExists(request, admin, id)
    await deleteRoleIfExists(request, admin, roleId)
  }
})

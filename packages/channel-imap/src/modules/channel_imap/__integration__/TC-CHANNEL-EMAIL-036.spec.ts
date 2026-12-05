import { expect, test, type APIRequestContext } from '@playwright/test'
import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteChannelIfExists } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

/**
 * TC-CHANNEL-EMAIL-036 — two live IMAP mailboxes of one user poll and send with
 * their own accounts (#11702).
 *
 * Needs a disposable GreenMail with authentication enabled, so it skips unless
 * `OM_TEST_GREENMAIL_HOST` is set:
 *
 *   docker run -d -p 3025:3025 -p 3143:3143 -p 8080:8080 \
 *     -e GREENMAIL_OPTS='-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=alpha:alpha-secret@om.test,beta:beta-secret@om.test' \
 *     greenmail/standalone:2.1.3
 *
 * and start the app with `OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS=true` and
 * `OM_CHANNEL_IMAP_ALLOW_INSECURE_TRANSPORT=true`.
 */
const host = process.env.OM_TEST_GREENMAIL_HOST
const smtpPort = Number(process.env.OM_TEST_GREENMAIL_SMTP_PORT ?? 3025)
const imapPort = Number(process.env.OM_TEST_GREENMAIL_IMAP_PORT ?? 3143)

async function connectMailbox(request: APIRequestContext, token: string, user: 'alpha' | 'beta'): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/communication_channels/channels/connect/credentials', {
    token,
    data: {
      providerKey: 'imap',
      displayName: `TC-CHANNEL-EMAIL-036 ${user}`,
      credentials: {
        imapHost: host,
        imapPort,
        imapTls: 'none',
        imapUser: user,
        imapPassword: `${user}-secret`,
        smtpHost: host,
        smtpPort,
        smtpTls: 'none',
        smtpUser: user,
        smtpPassword: `${user}-secret`,
        fromAddress: `${user}@om.test`,
      },
    },
  })
  expect(response.status(), await response.text()).toBeLessThan(300)
  const body = await readJsonSafe<{ channelId?: string }>(response)
  expect(body?.channelId).toBeTruthy()
  return body?.channelId as string
}

async function readSenders(user: 'alpha' | 'beta', subject: string): Promise<string[]> {
  const client = new ImapFlow({
    host: host as string,
    port: imapPort,
    secure: false,
    auth: { user, pass: `${user}-secret` },
    logger: false,
  })
  await client.connect()
  try {
    await client.mailboxOpen('INBOX')
    const senders: string[] = []
    for await (const message of client.fetch('1:*', { envelope: true })) {
      if (message.envelope?.subject === subject) senders.push(message.envelope.from?.[0]?.address ?? '')
    }
    return senders
  } finally {
    await client.logout()
  }
}

async function expectSendUsesOwnAccount(
  request: APIRequestContext,
  token: string,
  input: { channelId: string; from: 'alpha' | 'beta'; to: 'alpha' | 'beta'; subject: string },
): Promise<void> {
  const sent = await apiRequest(request, 'POST', '/api/communication_channels/send-as-user', {
    token,
    data: {
      userChannelId: input.channelId,
      to: [`${input.to}@om.test`],
      subject: input.subject,
      body: { plain: input.subject },
    },
  })
  expect(sent.status(), await sent.text()).toBe(202)
  await expect
    .poll(() => readSenders(input.to, input.subject), { timeout: 60_000, intervals: [2_000] })
    .toEqual([`${input.from}@om.test`])
}

async function expectPollReadsOwnMailbox(
  request: APIRequestContext,
  token: string,
  input: { channelId: string; mailbox: 'alpha' | 'beta'; subject: string; sender: string },
): Promise<void> {
  const transport = nodemailer.createTransport({
    host,
    port: smtpPort,
    secure: false,
    ignoreTLS: true,
    auth: { user: 'alpha', pass: 'alpha-secret' },
  })
  await transport.sendMail({
    from: input.sender,
    to: `${input.mailbox}@om.test`,
    subject: input.subject,
    text: input.subject,
  })
  await expect
    .poll(
      async () => {
        await apiRequest(request, 'POST', `/api/communication_channels/channels/${input.channelId}/poll-now`, { token })
        const inbox = await apiRequest(request, 'GET', '/api/messages?folder=inbox&pageSize=50', { token })
        const body = await readJsonSafe<{ items?: Array<{ subject?: string }> }>(inbox)
        return body?.items?.some((message) => message.subject === input.subject) ?? false
      },
      { timeout: 60_000, intervals: [2_000] },
    )
    .toBe(true)
}

test.describe('TC-CHANNEL-EMAIL-036: two IMAP mailboxes of one user', () => {
  test.skip(!host, 'OM_TEST_GREENMAIL_HOST is not set; this scenario needs a disposable GreenMail server.')

  test('each channel keeps its own credentials for send and poll', async ({ request }) => {
    test.setTimeout(180_000)
    const token = await getAuthToken(request, 'admin')
    const channelIds: string[] = []
    const stamp = Date.now()
    const sender = `tc036-${stamp}@example.com`
    let personId: string | null = null
    try {
      const created = await apiRequest(request, 'POST', '/api/customers/people', {
        token,
        data: { firstName: 'TC036', lastName: 'Sender', displayName: `TC036 Sender ${stamp}`, primaryEmail: sender },
      })
      expect(created.status(), await created.text()).toBe(201)
      personId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null

      const alphaId = await connectMailbox(request, token, 'alpha')
      channelIds.push(alphaId)
      const betaId = await connectMailbox(request, token, 'beta')
      channelIds.push(betaId)

      await expectPollReadsOwnMailbox(request, token, {
        channelId: alphaId,
        mailbox: 'alpha',
        sender,
        subject: `TC-036 inbound alpha ${stamp}`,
      })
      await expectPollReadsOwnMailbox(request, token, {
        channelId: betaId,
        mailbox: 'beta',
        sender,
        subject: `TC-036 inbound beta ${stamp}`,
      })
      await expectSendUsesOwnAccount(request, token, {
        channelId: alphaId,
        from: 'alpha',
        to: 'beta',
        subject: `TC-036 alpha to beta ${stamp}`,
      })
      await expectSendUsesOwnAccount(request, token, {
        channelId: betaId,
        from: 'beta',
        to: 'alpha',
        subject: `TC-036 beta to alpha ${stamp}`,
      })
    } finally {
      for (const channelId of channelIds) await deleteChannelIfExists(request, token, channelId)
      if (personId) await apiRequest(request, 'DELETE', `/api/customers/people?id=${personId}`, { token })
    }
  })
})

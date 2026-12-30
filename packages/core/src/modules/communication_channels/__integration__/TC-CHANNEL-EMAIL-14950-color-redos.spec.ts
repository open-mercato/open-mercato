import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteChannelIfExists,
  ingestInboundEmailMessage,
  isChannelSeedingAvailable,
  purgeSeededInboundMessage,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Regression coverage for #14950 (linear-time CSS color sanitization and inbound HTML storage cap)',
  dependsOnModules: ['communication_channels', 'customers', 'messages'],
}

const MAX_INBOUND_EMAIL_HTML_BODY_CHARS = 512 * 1024

type EnrichedMessageDetail = {
  id?: string
  _channelPayload?: {
    sanitizedHtml?: string | null
    channelPayload?: {
      html?: string | null
      htmlTruncated?: boolean
    } | null
  } | null
}

test.describe('TC-CHANNEL-EMAIL-14950: inbound email color ReDoS protection and HTML storage cap', () => {
  test('opens inbound emails with 125k unclosed color values quickly, preserves valid colors, and caps oversized HTML', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    test.skip(
      !(await isChannelSeedingAvailable(request, token)),
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.',
    )

    const stamp = randomUUID()
    const senderAddress = `qa-redos-14950-${stamp}@example.test`
    let channelId: string | null = null
    let personId: string | null = null
    const seededRecords: Array<{ messageId: string; conversationId: string; channelLinkId: string }> = []

    try {
      channelId = await seedConnectedChannel(request, token, {
        displayName: `TC-CHANNEL-EMAIL-14950 ${stamp}`,
        externalIdentifier: `qa-redos-14950-${stamp}@test-seed.local`,
      })

      personId = await createPersonFixture(request, token, {
        firstName: 'Inbound14950',
        lastName: 'Sender',
        displayName: `Inbound14950 Sender ${stamp}`,
        primaryEmail: senderAddress,
      })

      // 1. Exact #14950 ReDoS payload: 125,000-character unclosed rgb/hsl values
      const longSpaces = ' '.repeat(125_000)
      const redosHtml = `<p style="color:rgb(${longSpaces}">RGB body</p><p style="background-color:hsl(${longSpaces}">HSL body</p>`
      const redosIngest = await ingestInboundEmailMessage(request, token, {
        channelId,
        senderAddress,
        subject: `TC-14950 ReDoS ${stamp}`,
        body: 'Fallback plain text',
        html: redosHtml,
        externalMessageId: `<qa-14950-redos-${stamp}@example.test>`,
        externalConversationId: `inbound-seed:qa-14950-redos-${stamp}`,
      })
      if (redosIngest.messageId && redosIngest.conversationId && redosIngest.channelLinkId) {
        seededRecords.push({
          messageId: redosIngest.messageId,
          conversationId: redosIngest.conversationId,
          channelLinkId: redosIngest.channelLinkId,
        })
      }
      expect(redosIngest.status).toBe('created')
      expect(redosIngest.messageId).toBeTruthy()

      const openStartMs = Date.now()
      const redosDetailResp = await apiRequest(
        request,
        'GET',
        `/api/messages/${redosIngest.messageId}?skipMarkRead=1`,
        { token },
      )
      const openElapsedMs = Date.now() - openStartMs
      expect(redosDetailResp.status(), 'Opening ReDoS email should succeed').toBe(200)
      expect(openElapsedMs, 'Opening 125k unclosed rgb/hsl email should not block the event loop').toBeLessThan(5_000)
      const redosDetail = await readJsonSafe<EnrichedMessageDetail>(redosDetailResp)
      expect(redosDetail?._channelPayload?.sanitizedHtml).toBe('<p>RGB body</p><p>HSL body</p>')

      // 2. Valid rgb/rgba/hsl/hsla color declarations remain intact
      const validColorsHtml = [
        '<p style="color:rgb(10, 20, 30)">RGB ok</p>',
        '<p style="background-color:rgba(10, 20, 30, 0.5)">RGBA ok</p>',
        '<p style="color:hsl(120, 100%, 50%)">HSL ok</p>',
        '<p style="background-color:hsla(120, 100%, 50%, 0.25)">HSLA ok</p>',
      ].join('')
      const validIngest = await ingestInboundEmailMessage(request, token, {
        channelId,
        senderAddress,
        subject: `TC-14950 valid colors ${stamp}`,
        body: 'Valid colors',
        html: validColorsHtml,
        externalMessageId: `<qa-14950-valid-${stamp}@example.test>`,
        externalConversationId: `inbound-seed:qa-14950-valid-${stamp}`,
      })
      if (validIngest.messageId && validIngest.conversationId && validIngest.channelLinkId) {
        seededRecords.push({
          messageId: validIngest.messageId,
          conversationId: validIngest.conversationId,
          channelLinkId: validIngest.channelLinkId,
        })
      }
      expect(validIngest.status).toBe('created')
      expect(validIngest.messageId).toBeTruthy()

      const validDetailResp = await apiRequest(
        request,
        'GET',
        `/api/messages/${validIngest.messageId}?skipMarkRead=1`,
        { token },
      )
      expect(validDetailResp.status()).toBe(200)
      const validDetail = await readJsonSafe<EnrichedMessageDetail>(validDetailResp)
      expect(validDetail?._channelPayload?.sanitizedHtml).toContain('color:rgb(10, 20, 30)')
      expect(validDetail?._channelPayload?.sanitizedHtml).toContain('background-color:rgba(10, 20, 30, 0.5)')
      expect(validDetail?._channelPayload?.sanitizedHtml).toContain('color:hsl(120, 100%, 50%)')
      expect(validDetail?._channelPayload?.sanitizedHtml).toContain('background-color:hsla(120, 100%, 50%, 0.25)')

      // 3. Oversized inbound HTML (> 512 KiB) is bounded at ingest time
      const oversizedHtml = `<p>Opening</p><p>${'x'.repeat(MAX_INBOUND_EMAIL_HTML_BODY_CHARS + 4_096)}</p>`
      const oversizedIngest = await ingestInboundEmailMessage(request, token, {
        channelId,
        senderAddress,
        subject: `TC-14950 oversized html ${stamp}`,
        body: 'Oversized HTML',
        html: oversizedHtml,
        externalMessageId: `<qa-14950-oversized-${stamp}@example.test>`,
        externalConversationId: `inbound-seed:qa-14950-oversized-${stamp}`,
      })
      if (oversizedIngest.messageId && oversizedIngest.conversationId && oversizedIngest.channelLinkId) {
        seededRecords.push({
          messageId: oversizedIngest.messageId,
          conversationId: oversizedIngest.conversationId,
          channelLinkId: oversizedIngest.channelLinkId,
        })
      }
      expect(oversizedIngest.status).toBe('created')
      expect(oversizedIngest.messageId).toBeTruthy()

      const oversizedDetailResp = await apiRequest(
        request,
        'GET',
        `/api/messages/${oversizedIngest.messageId}?skipMarkRead=1`,
        { token },
      )
      expect(oversizedDetailResp.status()).toBe(200)
      const oversizedDetail = await readJsonSafe<EnrichedMessageDetail>(oversizedDetailResp)
      const storedHtml = oversizedDetail?._channelPayload?.channelPayload?.html
      expect(typeof storedHtml).toBe('string')
      expect(storedHtml!.length).toBe(MAX_INBOUND_EMAIL_HTML_BODY_CHARS)
      expect(oversizedDetail?._channelPayload?.channelPayload?.htmlTruncated).toBe(true)
      expect(oversizedDetail?._channelPayload?.sanitizedHtml).toContain('<p>Opening</p>')
    } finally {
      for (const seeded of seededRecords) {
        await purgeSeededInboundMessage(request, token, channelId, seeded)
      }
      await deleteChannelIfExists(request, token, channelId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})

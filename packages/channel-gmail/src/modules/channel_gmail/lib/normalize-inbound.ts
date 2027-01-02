import type { NormalizedInboundMessage } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import {
  normalizeMimeInbound,
  type ParsedMail,
} from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import {
  parseMailStreamWithTimeout,
  parseMimeWithTimeout,
  type MailParserConstructor,
} from '@open-mercato/core/modules/communication_channels/lib/parse-mime'

/**
 * Prefix for the hub conversation ref of a Gmail-threaded conversation; the raw
 * Gmail `threadId` follows it. Single-sourced here (where the ref is formed) and
 * re-used by the outbound converter to recover the thread id for replies.
 */
export const GMAIL_THREAD_REF_PREFIX = 'gmail-thread:'

/**
 * Convert a Gmail `messages.get?format=raw` response to the hub's canonical
 * `NormalizedInboundMessage`. Gmail returns the full RFC2822 message base64url-encoded,
 * so we parse with `mailparser` (same library the IMAP provider uses) and let the
 * shared `normalizeMimeInbound` helper handle threading / attachments / headers,
 * layering in Gmail-specific metadata (`threadId`, `labelIds`, Gmail message id).
 *
 * Threading uses Gmail's `threadId` (more reliable than In-Reply-To inside
 * Gmail's mailbox).
 */

export interface NormalizeInboundGmailOptions {
  rawMessage: Buffer
  gmailMessageId: string
  gmailThreadId: string
  gmailLabelIds?: string[]
  accountIdentifier: string
  /** Gmail `internalDate`: when Gmail received the message. Wins over the MIME Date header. */
  receivedAt?: Date
  /** Used only when neither `receivedAt` nor a usable Date header is available. */
  fallbackDate?: Date | null
  /** Optional wall-clock limit (ms) for MIME parsing; defaults to `OM_CHANNEL_MIME_PARSE_TIMEOUT_MS` / 30s. */
  parseTimeoutMs?: number
}

export async function normalizeInboundGmailMessage(
  options: NormalizeInboundGmailOptions,
): Promise<NormalizedInboundMessage> {
  const mailparser = (await import('mailparser')) as unknown as {
    MailParser?: MailParserConstructor
    simpleParser: (buf: Buffer | string) => Promise<ParsedMail>
  }
  const parsed = typeof mailparser.MailParser === 'function'
    ? await parseMailStreamWithTimeout(options.rawMessage, mailparser.MailParser, { timeoutMs: options.parseTimeoutMs })
    : await parseMimeWithTimeout(options.rawMessage, (buf) => mailparser.simpleParser(buf), { timeoutMs: options.parseTimeoutMs })

  const gmailLabelIds = options.gmailLabelIds ?? []
  const gmailFields = {
    gmailMessageId: options.gmailMessageId,
    providerMessageId: options.gmailMessageId,
    gmailThreadId: options.gmailThreadId,
    gmailLabelIds,
    isSentCopy: gmailLabelIds.includes('SENT'),
  }
  return normalizeMimeInbound({
    parsed,
    accountIdentifier: options.accountIdentifier,
    fallbackMessageId: `gmail:${options.gmailMessageId}@${options.accountIdentifier}`,
    // Gmail's threadId is authoritative for conversation grouping.
    resolveConversationId: () => `${GMAIL_THREAD_REF_PREFIX}${options.gmailThreadId}`,
    receivedAt: options.receivedAt,
    fallbackDate: options.fallbackDate,
    channelMetadata: () => gmailFields,
    channelPayload: () => gmailFields,
  })
}

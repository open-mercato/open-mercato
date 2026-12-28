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
 * Convert a raw RFC2822 MIME buffer (delivered by IMAP fetch) to the hub's
 * canonical `NormalizedInboundMessage`. Parses with `mailparser`, then delegates
 * threading / attachments / headers to the shared `normalizeMimeInbound` helper.
 *
 * Threading:
 *   - `externalMessageId`     := MIME `Message-ID` header (RFC2822). Required by
 *     IMAP/SMTP. Fallbacks include the mailbox and UIDVALIDITY when known.
 *     For INBOX we also supply the old UID-only key for replay detection.
 *   - `replyToExternalId`     := `In-Reply-To` header (single value).
 *   - `externalConversationId` := the root of the References chain when present,
 *     otherwise the message id itself (single-message thread).
 */

export interface NormalizeInboundOptions {
  rawMessage: Buffer
  /** UID from the IMAP fetch — embedded into `channelMetadata.uid` for diagnostics. */
  uid?: number
  /** External identifier of the receiving channel (typically the account's email). */
  accountIdentifier: string
  /** IMAP `INTERNALDATE`: when the server received the message. Wins over the MIME Date header. */
  receivedAt?: Date
  /** Used only when neither `receivedAt` nor a usable Date header is available. */
  fallbackDate?: Date | null
  /** Mailbox the message was read from, when the channel reads selected mailboxes. */
  mailbox?: string
  /** UIDVALIDITY of `mailbox` at fetch time. */
  uidValidity?: number
  /** Optional wall-clock limit (ms) for MIME parsing; defaults to `OM_CHANNEL_MIME_PARSE_TIMEOUT_MS` / 30s. */
  parseTimeoutMs?: number
}

export function buildImapFallbackMessageId(options: Pick<NormalizeInboundOptions, 'uid' | 'accountIdentifier' | 'mailbox' | 'uidValidity'>): string {
  const uid = options.uid ?? 'unknown'
  const mailbox = options.mailbox && options.mailbox.toUpperCase() !== 'INBOX' ? options.mailbox : 'INBOX'
  if (mailbox === 'INBOX' && options.uidValidity === undefined) return `imap:${uid}@${options.accountIdentifier}`
  return `imap:${encodeURIComponent(mailbox)}:${options.uidValidity ?? 'unknown'}:${uid}@${options.accountIdentifier}`
}

export async function normalizeInboundImapMessage(
  options: NormalizeInboundOptions,
): Promise<NormalizedInboundMessage> {
  const mailparser = (await import('mailparser')) as unknown as {
    MailParser?: MailParserConstructor
    simpleParser: (buf: Buffer | string) => Promise<ParsedMail>
  }
  const parsed = typeof mailparser.MailParser === 'function'
    ? await parseMailStreamWithTimeout(options.rawMessage, mailparser.MailParser, { timeoutMs: options.parseTimeoutMs })
    : await parseMimeWithTimeout(options.rawMessage, (buf) => mailparser.simpleParser(buf), { timeoutMs: options.parseTimeoutMs })

  const fallbackMessageId = buildImapFallbackMessageId(options)
  const normalized = normalizeMimeInbound({
    parsed,
    accountIdentifier: options.accountIdentifier,
    fallbackMessageId,
    resolveConversationId: ({ messageId, references }) => references[0] ?? messageId,
    receivedAt: options.receivedAt,
    fallbackDate: options.fallbackDate,
    channelMetadata: () => (options.mailbox ? { uid: options.uid, mailbox: options.mailbox } : { uid: options.uid }),
  })
  if (normalized.externalMessageId === fallbackMessageId && options.uidValidity !== undefined && (options.mailbox ?? 'INBOX').toUpperCase() === 'INBOX') {
    normalized.channelMetadata = {
      ...normalized.channelMetadata,
      legacyExternalMessageId: buildImapFallbackMessageId({ uid: options.uid, accountIdentifier: options.accountIdentifier }),
    }
  }
  return normalized
}

import type { NormalizedInboundMessage } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import {
  normalizeMimeInbound,
  type ParsedMail,
} from '@open-mercato/core/modules/communication_channels/lib/email-mime'

/**
 * Convert a raw RFC2822 MIME buffer (delivered by IMAP fetch) to the hub's
 * canonical `NormalizedInboundMessage`. Parses with `mailparser`, then delegates
 * threading / attachments / headers to the shared `normalizeMimeInbound` helper.
 *
 * Threading:
 *   - `externalMessageId`     := MIME `Message-ID` header (RFC2822). Required by
 *     IMAP/SMTP; if missing we fall back to `imap:<uid>@<account>` so downstream
 *     idempotency still has a deterministic key. A message read from a mailbox
 *     other than INBOX falls back to `imap:<encoded path>:<uidValidity>:<uid>@<account>`,
 *     because a UID is unique only within one mailbox and UIDVALIDITY.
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
}

export function buildImapFallbackMessageId(options: Pick<NormalizeInboundOptions, 'uid' | 'accountIdentifier' | 'mailbox' | 'uidValidity'>): string {
  const uid = options.uid ?? 'unknown'
  if (options.mailbox && options.mailbox.toUpperCase() !== 'INBOX') {
    return `imap:${encodeURIComponent(options.mailbox)}:${options.uidValidity ?? 'unknown'}:${uid}@${options.accountIdentifier}`
  }
  return `imap:${uid}@${options.accountIdentifier}`
}

export async function normalizeInboundImapMessage(
  options: NormalizeInboundOptions,
): Promise<NormalizedInboundMessage> {
  const mailparser = (await import('mailparser')) as unknown as {
    simpleParser: (buf: Buffer | string) => Promise<ParsedMail>
  }
  const parsed = await mailparser.simpleParser(options.rawMessage)

  return normalizeMimeInbound({
    parsed,
    accountIdentifier: options.accountIdentifier,
    fallbackMessageId: buildImapFallbackMessageId(options),
    resolveConversationId: ({ messageId, references }) => references[0] ?? messageId,
    receivedAt: options.receivedAt,
    fallbackDate: options.fallbackDate,
    channelMetadata: () => (options.mailbox ? { uid: options.uid, mailbox: options.mailbox } : { uid: options.uid }),
  })
}

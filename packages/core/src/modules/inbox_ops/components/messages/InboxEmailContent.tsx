'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { MessageContentProps } from '@open-mercato/shared/modules/messages/types'
import { Badge } from '@open-mercato/ui/primitives/badge'
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/components/messages/InboxEmailContent.tsx

export function InboxEmailContent({ message }: MessageContentProps) {
  const t = useT()
=======
import { formatExternalEmailSender } from '../../lib/externalSender'
import { EmailAttachmentsList } from '../attachments/EmailAttachmentsList'

type InboxEmailMessage = MessageContentProps['message'] & {
  externalEmail?: string | null
  externalName?: string | null
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readSnapshotString(
  snapshot: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | null {
  if (!snapshot) return null
  for (const key of keys) {
    const value = readNonEmptyString(snapshot[key])
    if (value) return value
  }
  return null
}

export function InboxEmailContent({ message, objects }: MessageContentProps) {
  const t = useT()
  // The mirrored Message links its email as an `inbox_ops`/`inbox_email` object; the attachments are
  // listed from the email itself (never copied onto the Message) and hidden when the viewer may not read it.
  const emailObject = objects?.find((object) => object.entityModule === 'inbox_ops' && object.entityType === 'inbox_email') ?? null
  const emailId = emailObject?.entityId ?? null
  const locale = useLocale()
  const inboxMessage = message as InboxEmailMessage
  // Never render `message.senderName`: it comes from the platform `senderUserId`
  // (absent for SYSTEM_SENDER_USER_ID, or a mistakenly attributed staff member on legacy records).
  const externalEmail = readNonEmptyString(inboxMessage.externalEmail)
    ?? readSnapshotString(emailObject?.snapshot, ['externalEmail', 'forwardedByAddress', 'from'])
  const externalName = readNonEmptyString(inboxMessage.externalName)
    ?? readSnapshotString(emailObject?.snapshot, ['externalName', 'forwardedByName'])
  const externalSender = formatExternalEmailSender(externalName, externalEmail)
>>>>>>> b56a1396e6 (fix(inbox_ops): use system sender for incoming email messages (#14000) (#14510)):packages/inbox-ops/src/modules/inbox_ops/components/messages/InboxEmailContent.tsx

  return (
    <div className="space-y-4" data-testid="inbox-email-content">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" className="text-xs">
          {t('inbox_ops.title', 'AI Inbox Actions')}
        </Badge>
        {externalSender ? (
          <span className="text-sm text-muted-foreground break-all">
            {externalSender}
          </span>
        ) : null}
      </div>

      <div>
        <h3 className="text-base font-semibold">{message.subject}</h3>
        {message.sentAt ? (
          <p className="text-xs text-muted-foreground">
            {new Date(message.sentAt).toLocaleString()}
          </p>
        ) : null}
      </div>

      {message.body ? (
        <pre className="whitespace-pre-wrap break-words rounded-md bg-muted/30 p-4 text-sm leading-relaxed">
          {message.body}
        </pre>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t('inbox_ops.no_email_content', 'No email content available')}
        </p>
      )}
    </div>
  )
}

export default InboxEmailContent

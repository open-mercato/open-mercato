"use client"

import type { MessageListItemProps } from '@open-mercato/shared/modules/messages/types'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime, formatDisplayTime, todayInZone } from '@open-mercato/ui/primitives/date-format'
import { resolveDisplayTimeZone, useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { cn } from '@open-mercato/shared/lib/utils'
import { CheckCircle2, FileText, Paperclip, Zap } from 'lucide-react'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'

function formatDateTime(
  value: Date | null,
  unknownDate: string,
  locale: string,
  settings: ResolvedDateLocaleSettings,
): string {
  return formatDisplayDateTime(value, locale, settings) ?? unknownDate
}

function formatSentTime(
  value: Date | null,
  unknownDate: string,
  locale: string,
  settings: ResolvedDateLocaleSettings,
): string {
  if (!value) return unknownDate
  if (Number.isNaN(value.getTime())) return unknownDate

  const timeZone = resolveDisplayTimeZone(settings)
  const today = todayInZone(timeZone)
  const sentDay = todayInZone(timeZone, value)
  if (today === sentDay) {
    return formatDisplayTime(value, locale, settings) ?? unknownDate
  }

  const isSameYear = today.slice(0, 4) === sentDay.slice(0, 4)
  if (isSameYear) {
    return value.toLocaleDateString(settings.locale ?? locale, { month: 'short', day: 'numeric', timeZone })
  }

  return value.toLocaleDateString(settings.locale ?? locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone })
}

function truncateWords(value: string, maxWords: number): string {
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (!normalized) return ''
  const words = normalized.split(' ')
  if (words.length <= maxWords) return normalized
  return `${words.slice(0, maxWords).join(' ')}...`
}

export function DefaultMessageListItem({ message, onClick }: MessageListItemProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const senderLabel = message.senderName?.trim() || t('messages.list.noRecipient', '(No recipient)')
  const subject = message.subject.trim() || t('messages.list.noSubject', '(No subject)')
  const unknownDate = t('messages.unknownDate', 'Unknown date')
  const draftStatusLabel = t('messages.status.draft', 'Draft')
  const scheduledLabel = message.scheduledAt
    ? t('messages.detail.scheduledFor', 'Scheduled for {date}', { date: formatDateTime(message.scheduledAt, unknownDate, locale, dateLocaleSettings) })
    : null
  const absoluteSentAt = scheduledLabel ?? (
    message.isDraft
      ? null
      : formatDateTime(message.sentAt, unknownDate, locale, dateLocaleSettings)
  )
  const sentAtLabel = scheduledLabel ?? (
    message.isDraft
      ? draftStatusLabel
      : formatSentTime(message.sentAt, unknownDate, locale, dateLocaleSettings)
  )
  const ariaLabel = scheduledLabel
    ? t('messages.openDraftDetailedA11y', 'Open draft {subject}, {sender}, {status}', {
        subject,
        sender: senderLabel,
        status: scheduledLabel,
      })
    : message.isDraft
      ? t('messages.openDraftDetailedA11y', 'Open draft {subject}, {sender}, {status}', {
          subject,
          sender: senderLabel,
          status: draftStatusLabel,
        })
      : t('messages.openMessageDetailedA11y', 'Open message {subject} from {sender}, sent {sentAt}', {
          subject,
          sender: senderLabel,
          sentAt: absoluteSentAt ?? unknownDate,
        })
  const bodyPreview = truncateWords(message.body || '', 16)

  return (
    <div
      className={cn(
        'group min-w-0 w-full cursor-pointer rounded-md px-2 py-2 transition-colors hover:bg-muted/50',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
      )}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className={cn('w-28 flex-shrink-0 truncate text-sm sm:w-40 md:w-56', message.unread ? 'font-semibold' : 'font-normal')}>
          {senderLabel}
        </span>

        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
          <span className={cn('truncate text-foreground', message.unread ? 'font-semibold' : 'font-normal')}>
            {subject}
          </span>
          {bodyPreview ? (
            <>
              <span className="text-muted-foreground">-</span>
              <span className="truncate text-muted-foreground">{bodyPreview}</span>
            </>
          ) : null}
        </div>

        <div className="flex flex-shrink-0 items-center gap-1.5 text-muted-foreground">
          {message.hasObjects ? <FileText className="h-3.5 w-3.5" aria-hidden /> : null}
          {message.hasAttachments ? <Paperclip className="h-3.5 w-3.5" aria-hidden /> : null}
          {message.hasActions && !message.actionTaken ? (
            <Zap className="h-3.5 w-3.5 text-amber-600" aria-hidden />
          ) : null}
          {message.actionTaken ? <CheckCircle2 className="h-3.5 w-3.5 text-green-600" aria-hidden /> : null}
        </div>

        <span
          className={cn('flex-shrink-0 whitespace-nowrap text-xs', message.unread ? 'font-semibold text-foreground' : 'font-normal text-muted-foreground')}
          title={scheduledLabel ?? (message.isDraft ? draftStatusLabel : (absoluteSentAt ?? unknownDate))}
        >
          {sentAtLabel}
        </span>
      </div>
    </div>
  )
}

export default DefaultMessageListItem

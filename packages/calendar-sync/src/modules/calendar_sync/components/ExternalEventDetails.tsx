'use client'

import * as React from 'react'
import Link from 'next/link'
import { ExternalLink, MapPin, Users } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Spinner } from '@open-mercato/ui/primitives/spinner'

export type ExternalEventDetailsItem = {
  key: string
  sourceId: string
  id: string
  redacted: boolean
  kind: string
  externalUrl?: string | null
}

export type ExternalEventDetailsProps = {
  item: ExternalEventDetailsItem
  onPromoted?: () => void
}

type EventDetailPayload =
  | { redacted: true }
  | {
      redacted: false
      id: string
      providerKey: string
      kind: string
      isPrivate: boolean
      isOwner: boolean
      canPromote: boolean
      requiresPrivateConfirmation: boolean
      title: string | null
      description: string | null
      location: string | null
      htmlLink: string | null
      attendees: Array<{
        email: string
        name: string | null
        status: string
        isOrganizer: boolean
        personId: string | null
        canCreatePerson: boolean
      }>
    }

export function ExternalEventDetails({ item }: ExternalEventDetailsProps) {
  const t = useT()
  const [loading, setLoading] = React.useState(true)
  const [detail, setDetail] = React.useState<EventDetailPayload | null>(null)

  React.useEffect(() => {
    if (item.redacted) {
      setDetail({ redacted: true })
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    void (async () => {
      try {
        const res = await apiCall<EventDetailPayload>(
          `/api/calendar_sync/events/${encodeURIComponent(item.id)}`,
        )
        if (active && res.ok && res.result) {
          setDetail(res.result)
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [item.id, item.redacted])

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5" />
        <span>{t('calendar_sync.connections.loading', 'Loading calendar connections…')}</span>
      </div>
    )
  }

  if (!detail || detail.redacted) {
    return (
      <p className="text-xs text-muted-foreground">
        {t('calendar_sync.external.detailsHidden', 'Event details are hidden by the calendar owner.')}
      </p>
    )
  }

  return (
    <div className="space-y-3 text-xs">
      {detail.location ? (
        <div className="flex items-start gap-1.5 text-muted-foreground">
          <MapPin className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="break-words">{detail.location}</span>
        </div>
      ) : null}

      {detail.description ? (
        <p className="whitespace-pre-line break-words text-foreground/90">{detail.description}</p>
      ) : null}

      {detail.attendees.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <Users className="size-3.5" aria-hidden />
            <span>{t('calendar_sync.external.attendees', 'Attendees')}</span>
          </div>
          <ul className="space-y-1">
            {detail.attendees.map((att) => (
              <li key={att.email} className="flex items-center justify-between gap-2">
                <div className="min-w-0 truncate">
                  {att.personId ? (
                    <Link
                      href={`/backend/customers/people/${encodeURIComponent(att.personId)}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {att.name || att.email}
                    </Link>
                  ) : (
                    <span className="text-foreground">{att.name ? `${att.name} (${att.email})` : att.email}</span>
                  )}
                </div>
                <span className="shrink-0 text-muted-foreground">{att.status}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {detail.htmlLink ? (
        <div>
          <a
            href={detail.htmlLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-primary hover:underline"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            <span>{t('calendar_sync.external.openInProvider', 'Open in external calendar')}</span>
          </a>
        </div>
      ) : null}
    </div>
  )
}

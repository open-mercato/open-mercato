"use client"

import * as React from 'react'
import { useDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'
import { Plus } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { extensionPoints } from '../../extension-points'
import type { CalendarHeaderProps } from './types'

export function CalendarHeader({ view, anchor, onNewEvent }: CalendarHeaderProps) {
  const t = useT()
  const locale = useLocale()
  const timeZone = useDisplayTimeZone()
  const headerActionsSpotId = extensionPoints.hosts.calendarHeaderActions.spotId
  const spotContext = React.useMemo(() => ({ view }), [view])

  const title = React.useMemo(() => {
    if (view === 'agenda') return t('customers.calendar.header.titleAgenda', 'Upcoming')
    if (view === 'month') {
      return new Intl.DateTimeFormat(locale, { timeZone, month: 'long', year: 'numeric' }).format(anchor)
    }
    return new Intl.DateTimeFormat(locale, { timeZone, month: 'short', day: '2-digit', year: 'numeric' }).format(anchor)
  }, [view, anchor, locale, t, timeZone])

  return (
    <header className="flex flex-wrap items-center gap-3 border-b py-4">
      <h1 className="min-w-0 truncate text-xl font-semibold text-foreground">{title}</h1>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <InjectionSpot spotId={headerActionsSpotId} context={spotContext} data={{}} />
        {onNewEvent ? (
          <Button
            type="button"
            onClick={onNewEvent}
            aria-label={t('customers.calendar.actions.newEvent', 'New event')}
          >
            <Plus aria-hidden="true" />
            <span className="hidden sm:inline">
              {t('customers.calendar.actions.newEvent', 'New event')}
            </span>
          </Button>
        ) : null}
      </div>
    </header>
  )
}

'use client'

import * as React from 'react'
import Link from 'next/link'
import { CalendarDays } from 'lucide-react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { CALENDAR_HUB_RETURN_URL } from '../../../lib/provider/connect-widget'

export default function CalendarHeaderConnectWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  const label = t('calendar_sync.hub.actions.connectCalendar', 'Connect calendar')

  return (
    <Button asChild variant="outline" aria-label={label} data-testid="calendar-header-connect-link">
      <Link href={CALENDAR_HUB_RETURN_URL}>
        <CalendarDays aria-hidden="true" />
        <span className="hidden sm:inline">{label}</span>
      </Link>
    </Button>
  )
}

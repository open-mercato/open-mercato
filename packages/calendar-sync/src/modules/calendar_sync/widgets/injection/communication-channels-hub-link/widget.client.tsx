'use client'

import * as React from 'react'
import Link from 'next/link'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { CALENDAR_HUB_RETURN_URL } from '../../../lib/provider/connect-widget'

export default function CommunicationChannelsHubLinkWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()

  return (
    <Alert status="information" className="mb-4" data-testid="communication-channels-calendar-hub-notice">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {t(
            'calendar_sync.hub.communicationChannels.notice',
            'Calendar connections are managed in Calendar Hub.',
          )}
        </span>
        <Link
          href={CALENDAR_HUB_RETURN_URL}
          className="font-medium underline underline-offset-4"
        >
          {t('calendar_sync.hub.communicationChannels.link', 'Open Calendar Hub')}
        </Link>
      </AlertDescription>
    </Alert>
  )
}

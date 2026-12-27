'use client'

import * as React from 'react'
import {
  ComponentReplacementHandles,
  type ComponentOverride,
} from '@open-mercato/shared/modules/widgets/component-registry'
import {
  ExternalEventDetails,
  type ExternalEventDetailsProps,
} from '../components/ExternalEventDetails'

const EXTERNAL_DETAILS_HANDLE = ComponentReplacementHandles.section(
  'customers.calendar-peek',
  'external-details',
)

export function withCalendarSyncExternalDetails(
  Original: React.ComponentType<ExternalEventDetailsProps>,
): React.ComponentType<ExternalEventDetailsProps> {
  function CalendarSyncExternalDetailsWrapper(props: ExternalEventDetailsProps) {
    if (props?.item?.sourceId === 'calendar_sync') {
      return React.createElement(ExternalEventDetails, props)
    }
    return React.createElement(Original, props)
  }
  return CalendarSyncExternalDetailsWrapper
}

export const componentOverrides: ComponentOverride[] = [
  {
    target: { componentId: EXTERNAL_DETAILS_HANDLE },
    priority: 50,
    metadata: { module: 'calendar_sync' },
    wrapper: (Original) =>
      withCalendarSyncExternalDetails(
        Original as React.ComponentType<ExternalEventDetailsProps>,
      ) as React.ComponentType<unknown>,
  },
]

export default componentOverrides

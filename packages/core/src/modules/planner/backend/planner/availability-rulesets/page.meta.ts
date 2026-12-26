import React from 'react'

import { CalendarClock } from 'lucide-react'

const scheduleIcon = React.createElement(CalendarClock, { size: 16 })

export const metadata = {
  requireAuth: true,
  requireFeatures: ['planner.manage_availability'],
  pageTitle: 'Availability schedules',
  pageTitleKey: 'planner.availabilityRuleSets.page.title',
  pageGroup: 'Module Configs',
  pageGroupKey: 'settings.sections.moduleConfigs',
  pageOrder: 9,
  icon: scheduleIcon,
  pageContext: 'settings' as const,
  breadcrumb: [{ label: 'Availability schedules', labelKey: 'planner.availabilityRuleSets.page.title' }],
}

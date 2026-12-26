import React from 'react'
import { CalendarDays } from 'lucide-react'

export const metadata = {
  requireAuth: true,
  requireFeatures: ['calendar_sync.configure'],
  pageTitle: 'Calendar sync',
  pageTitleKey: 'calendar_sync.settings.pageTitle',
  pageGroup: 'Configuration',
  pageGroupKey: 'settings.sections.configuration',
  pageOrder: 65,
  icon: React.createElement(CalendarDays, { size: 16 }),
  pageContext: 'settings' as const,
  breadcrumb: [
    { label: 'Settings', labelKey: 'calendar_sync.nav.settings' },
    { label: 'Calendar sync', labelKey: 'calendar_sync.settings.pageTitle' },
  ],
} as const

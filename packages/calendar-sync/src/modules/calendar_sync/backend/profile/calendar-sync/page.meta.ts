import React from 'react'
import { CalendarDays } from 'lucide-react'

export const metadata = {
  requireAuth: true,
  requireFeatures: ['calendar_sync.connect'],
  pageTitle: 'Calendar Hub',
  pageTitleKey: 'calendar_sync.connections.pageTitle',
  pageGroup: 'Account',
  pageGroupKey: 'profile.sections.account',
  pageOrder: 25,
  icon: React.createElement(CalendarDays, { size: 16 }),
  pageContext: 'profile' as const,
  breadcrumb: [
    { label: 'Profile', labelKey: 'calendar_sync.nav.profile' },
    { label: 'Calendar Hub', labelKey: 'calendar_sync.connections.pageTitle' },
  ],
} as const

"use client"

import * as React from 'react'
import { CalendarDays, Clock, Filter, PieChart, TrendingUp, Users, type LucideIcon } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export const ASK_STARTER_KEYS = ['sales', 'stuck', 'customers', 'funnel', 'channels', 'week'] as const

export type AskStarterKey = (typeof ASK_STARTER_KEYS)[number]

export const ASK_STARTER_ICONS: Record<AskStarterKey, LucideIcon> = {
  sales: TrendingUp,
  stuck: Clock,
  customers: Users,
  funnel: Filter,
  channels: PieChart,
  week: CalendarDays,
}

const ROTATE_MS = 3600

/** Cycles through the starter requests as the field placeholder so the empty box shows what it can do; stops once the user types. */
export function useRotatingPlaceholder(active: boolean): string {
  const t = useT()
  const items = React.useMemo(() => ASK_STARTER_KEYS.map((key) => t(`dashboards.widgets.ask.prompts.${key}.prompt`)), [t])
  const [index, setIndex] = React.useState(0)
  React.useEffect(() => {
    if (!active || items.length < 2) return
    const timer = window.setInterval(() => setIndex((current) => (current + 1) % items.length), ROTATE_MS)
    return () => window.clearInterval(timer)
  }, [active, items.length])
  return items[index] ?? ''
}

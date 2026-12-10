'use client'

import type { DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { OrderWatch } from './OrderWatch'

/** What the brief hands to a watch it hosts: its always-on section, or the answer to an ask. */
export type BriefWatchContext = {
  mode: 'brief' | 'ask'
  context: DashboardWidgetRenderContext
  refreshToken?: number
  goal?: string
  onExit?: () => void
}

export default function OrderWatchWidget({ context }: InjectionWidgetComponentProps<BriefWatchContext>) {
  return <OrderWatch mode={context.mode} context={context.context} refreshToken={context.refreshToken} goal={context.goal} onExit={context.onExit} />
}

"use client"

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { GUIDED_TOURS_OPEN_DIALOG_EVENT } from '../../../lib/dialog-event'

const GuidedToursDialog = React.lazy(() => import('../../../components/GuidedToursDialog'))

export default function GuidedToursDialogHost(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const [requested, setRequested] = React.useState(false)
  const [open, setOpen] = React.useState(false)

  React.useEffect(() => {
    const handler = () => {
      setRequested(true)
      setOpen(true)
    }
    window.addEventListener(GUIDED_TOURS_OPEN_DIALOG_EVENT, handler)
    return () => window.removeEventListener(GUIDED_TOURS_OPEN_DIALOG_EVENT, handler)
  }, [])

  if (!requested) return null
  return (
    <React.Suspense fallback={null}>
      <GuidedToursDialog open={open} onOpenChange={setOpen} />
    </React.Suspense>
  )
}

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { lazyCompanySection } from '../detail/lazyCompanySection'
import type { DealLineFormProps } from './DealLineForm'

const DealLineForm = lazyCompanySection(async () => (await import('./DealLineForm')).default)

type Props = Pick<DealLineFormProps, 'deal' | 'line' | 'runGuardedMutation' | 'saved'> & {
  close: (stale: boolean) => void
  restoreFocus: () => void
}

export function DealLineDialog({ close, restoreFocus, ...form }: Props) {
  const t = useT()
  const [saving, setSaving] = React.useState(false)
  const stale = React.useRef(false)
  const active = React.useRef(true)
  React.useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  function dismiss() {
    if (saving) return
    active.current = false
    close(stale.current)
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) dismiss() }}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
        className="max-h-screen overflow-y-auto sm:max-w-xl"
        onKeyDown={(event) => {
          if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            if (!saving) event.currentTarget.querySelector('form')?.requestSubmit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(form.line ? 'customers.deals.lineItems.edit' : 'customers.deals.lineItems.add')}</DialogTitle>
          <DialogDescription>{t('customers.deals.lineItems.netNote')}</DialogDescription>
        </DialogHeader>
        <DealLineForm
          {...form}
          active={active}
          saving={saving}
          setSaving={setSaving}
          onStale={() => { stale.current = true }}
          dismiss={dismiss}
        />
      </DialogContent>
    </Dialog>
  )
}

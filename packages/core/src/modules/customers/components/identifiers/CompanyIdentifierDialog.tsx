import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { lazyCompanySection } from '../detail/lazyCompanySection'
import type { EditableIdentifier } from './identifierRows'

const IdentifierForm = lazyCompanySection(async () => (await import('./CompanyIdentifierForm')).default)

export function IdentifierDialog({ companyId, row, close, saved, restoreFocus }: {
  companyId: string
  row: EditableIdentifier | null
  close: () => void
  saved: () => void
  restoreFocus: () => void
}) {
  const t = useT()
  const [saving, setSaving] = React.useState(false)
  const active = React.useRef(true)
  React.useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  function dismiss() {
    if (saving) return
    active.current = false
    close()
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
          <DialogTitle>{t(row ? 'customers.identifiers.edit' : 'customers.identifiers.add')}</DialogTitle>
          <DialogDescription>{t(row?.isPrimary ? 'customers.identifiers.editPrimary' : 'customers.identifiers.manual')}</DialogDescription>
        </DialogHeader>
        <IdentifierForm
          companyId={companyId}
          row={row}
          active={active}
          saving={saving}
          setSaving={setSaving}
          dismiss={dismiss}
          saved={saved}
        />
      </DialogContent>
    </Dialog>
  )
}

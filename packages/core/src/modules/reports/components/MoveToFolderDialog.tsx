"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { useT } from '@open-mercato/shared/lib/i18n/context'

/** Sentinel radio value for "top level" (no parent folder). */
const TOP_LEVEL = '__top__'

export type MoveTarget = { id: string; name: string; depth: number }

export type MoveToFolderDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  /** Offer "Top level" (folder moves only). */
  allowTopLevel: boolean
  targets: MoveTarget[]
  /** Resolves when the move succeeded; throws (after flashing) when it failed, which keeps the dialog open. */
  onMove: (folderId: string | null) => Promise<void>
}

/** Pick a destination folder for a folder or a report. Cmd/Ctrl+Enter moves, Escape cancels. */
export function MoveToFolderDialog({ open, onOpenChange, title, description, allowTopLevel, targets, onMove }: MoveToFolderDialogProps) {
  const t = useT()
  const [selected, setSelected] = React.useState<string>('')
  const [saving, setSaving] = React.useState(false)

  React.useEffect(() => {
    if (open) setSelected('')
  }, [open])

  const canMove = selected !== '' && !saving
  const empty = targets.length === 0 && !allowTopLevel

  const move = React.useCallback(async () => {
    if (!canMove) return
    setSaving(true)
    try {
      await onMove(selected === TOP_LEVEL ? null : selected)
      onOpenChange(false)
    } catch {
      // onMove already reported the failure; keep the dialog open.
    } finally {
      setSaving(false)
    }
  }, [canMove, onMove, onOpenChange, selected])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void move()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {empty ? (
          <p className="text-sm text-muted-foreground">
            {t('reports.list.move.noTargets', 'There is no other folder you can edit.')}
          </p>
        ) : (
          <div className="max-h-80 overflow-y-auto pr-1">
            <RadioGroup
              value={selected}
              onValueChange={setSelected}
              className="space-y-1"
              aria-label={t('reports.list.move.destination', 'Destination folder')}
            >
              {allowTopLevel ? (
                <RadioField value={TOP_LEVEL} label={t('reports.list.move.topLevel', 'Top level')} />
              ) : null}
              {targets.map((target) => (
                <div key={target.id} style={{ paddingLeft: `${target.depth * 16}px` }}>
                  <RadioField value={target.id} label={target.name} />
                </div>
              ))}
            </RadioGroup>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('reports.list.move.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={() => void move()} disabled={!canMove}>
            {saving ? t('reports.list.move.saving', 'Moving…') : t('reports.list.move.submit', 'Move')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default MoveToFolderDialog

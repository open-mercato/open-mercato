"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { FieldLabel } from '@open-mercato/ui/primitives/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type RenameFolderDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentName: string
  /** Resolves when the rename succeeded; throws (after flashing) when it failed, which keeps the dialog open. */
  onRename: (name: string) => Promise<void>
}

/** Rename a report folder. Enter or Cmd/Ctrl+Enter saves, Escape cancels. */
export function RenameFolderDialog({ open, onOpenChange, currentName, onRename }: RenameFolderDialogProps) {
  const t = useT()
  const [name, setName] = React.useState(currentName)
  const [saving, setSaving] = React.useState(false)

  React.useEffect(() => {
    if (open) setName(currentName)
  }, [open, currentName])

  const trimmed = name.trim()
  const canSave = trimmed.length > 0 && trimmed !== currentName && !saving

  const save = React.useCallback(async () => {
    if (!canSave) return
    setSaving(true)
    try {
      await onRename(trimmed)
      onOpenChange(false)
    } catch {
      // onRename already reported the failure; keep the dialog open.
    } finally {
      setSaving(false)
    }
  }, [canSave, onOpenChange, onRename, trimmed])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void save()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('reports.list.folders.rename.title', 'Rename folder')}</DialogTitle>
          <DialogDescription>
            {t('reports.list.folders.rename.description', 'Reports, dashboards and shares stay in the folder.')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <FieldLabel htmlFor="reports-rename-folder-name" required>
            {t('reports.list.folders.rename.name', 'Name')}
          </FieldLabel>
          <Input
            id="reports-rename-folder-name"
            value={name}
            autoFocus
            maxLength={200}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
                event.preventDefault()
                void save()
              }
            }}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('reports.list.folders.rename.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={() => void save()} disabled={!canSave}>
            {saving ? t('reports.list.folders.rename.saving', 'Saving…') : t('reports.list.folders.rename.submit', 'Rename')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default RenameFolderDialog

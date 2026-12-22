"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { FieldLabel } from '@open-mercato/ui/primitives/label'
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
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { folderDisplayName, orderFolderTree } from '../lib/folder-tree'
import type { FolderRow } from './FolderNavigator'

export type DuplicateKind = 'report' | 'dashboard'

export type DuplicateDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: DuplicateKind
  source: { id: string; name: string; folderId: string | null }
  /** Dialog title; defaults to "Duplicate report" / "Duplicate dashboard". */
  title?: string
  /** Extra body fields (the report builder's unsaved `definition` / `parameters` for "Save as…"). */
  extraPayload?: () => Record<string, unknown>
  /** Called with the id of the copy (callers navigate to it). */
  onDuplicated: (id: string) => void
}

const NAME_MAX = 200

/**
 * Name + folder picker for a report / dashboard copy. Lists the folders the
 * caller can edit; defaults to the source folder when editable, else the
 * caller's own private root. Cmd/Ctrl+Enter duplicates, Escape cancels.
 */
export function DuplicateDialog({ open, onOpenChange, kind, source, title, extraPayload, onDuplicated }: DuplicateDialogProps) {
  const t = useT()
  const [name, setName] = React.useState('')
  const [folderId, setFolderId] = React.useState('')
  const [folders, setFolders] = React.useState<FolderRow[] | null>(null)
  const [saving, setSaving] = React.useState(false)
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: `reports.${kind}.duplicate` })

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setName(t('reports.duplicate.defaultName', '{name} (copy)', { name: source.name }).slice(0, NAME_MAX))
    setFolders(null)
    void (async () => {
      const call = await apiCall<{ items?: FolderRow[] }>('/api/reports/folders?pageSize=100', undefined, { fallback: { items: [] } })
      if (cancelled) return
      const items = call.ok && Array.isArray(call.result?.items) ? call.result.items : []
      if (!call.ok) flash(t('reports.list.error.foldersLoad', 'Failed to load folders.'), 'error')
      setFolders(items)
      const editable = items.filter((folder) => folder.permission === 'edit')
      const sourceFolder = editable.find((folder) => folder.id === source.folderId)
      const ownRoot = editable.find((folder) => folder.kind === 'private' && folder.ownedByViewer && folder.parentFolderId === null)
      setFolderId(sourceFolder?.id ?? ownRoot?.id ?? editable[0]?.id ?? '')
    })()
    return () => { cancelled = true }
  }, [open, source.folderId, source.name, t])

  const targets = React.useMemo(
    () => orderFolderTree((folders ?? []).filter((folder) => folder.permission === 'edit')),
    [folders],
  )
  const trimmed = name.trim()
  const canSave = trimmed.length > 0 && folderId !== '' && !saving

  const save = React.useCallback(async () => {
    if (!canSave) return
    setSaving(true)
    const payload = { name: trimmed, folderId, ...(extraPayload ? extraPayload() : {}) }
    const path = kind === 'report' ? 'reports' : 'dashboards'
    try {
      const response = await runMutation({
        operation: () =>
          apiCallOrThrow<{ id?: string }>(`/api/reports/${path}/${encodeURIComponent(source.id)}/duplicate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        context: { formId: `reports.${kind}.duplicate`, resourceKind: `reports.${kind}` },
        mutationPayload: payload,
      })
      const createdId = typeof response.result?.id === 'string' ? response.result.id : null
      if (!createdId) throw new Error(t('reports.duplicate.error', 'Failed to duplicate.'))
      flash(
        kind === 'report'
          ? t('reports.duplicate.reportSuccess', 'Report duplicated.')
          : t('reports.duplicate.dashboardSuccess', 'Dashboard duplicated.'),
        'success',
      )
      onOpenChange(false)
      onDuplicated(createdId)
    } catch (err) {
      flash(err instanceof Error && err.message ? err.message : t('reports.duplicate.error', 'Failed to duplicate.'), 'error')
    } finally {
      setSaving(false)
    }
  }, [canSave, extraPayload, folderId, kind, onDuplicated, onOpenChange, runMutation, source.id, t, trimmed])

  const defaultTitle = kind === 'report'
    ? t('reports.duplicate.reportTitle', 'Duplicate report')
    : t('reports.duplicate.dashboardTitle', 'Duplicate dashboard')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        data-testid="reports-duplicate-dialog"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void save()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title ?? defaultTitle}</DialogTitle>
          <DialogDescription>
            {kind === 'report'
              ? t('reports.duplicate.reportDescription', 'The copy is yours and keeps the definition, parameters and formatting. Schedules, snapshots, embeds and shares are not copied.')
              : t('reports.duplicate.dashboardDescription', 'The copy is yours and keeps the tiles, layout, parameters and filters. It runs as each viewer; embeds and shares are not copied.')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <FieldLabel htmlFor="reports-duplicate-name" required>
              {t('reports.duplicate.name', 'Name')}
            </FieldLabel>
            <Input
              id="reports-duplicate-name"
              data-testid="reports-duplicate-name"
              value={name}
              autoFocus
              maxLength={NAME_MAX}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <FieldLabel>{t('reports.duplicate.folder', 'Folder')}</FieldLabel>
            {folders === null ? (
              <p className="text-sm text-muted-foreground">{t('reports.duplicate.loadingFolders', 'Loading folders…')}</p>
            ) : targets.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t('reports.list.duplicate.noFolder', 'Create a folder first: there is no folder you can add the copy to.')}
              </p>
            ) : (
              <div className="max-h-64 overflow-y-auto pr-1">
                <RadioGroup
                  value={folderId}
                  onValueChange={setFolderId}
                  className="space-y-1"
                  aria-label={t('reports.duplicate.folder', 'Folder')}
                  data-testid="reports-duplicate-folders"
                >
                  {targets.map(({ folder, depth }) => (
                    <div key={folder.id} style={{ paddingLeft: `${depth * 16}px` }}>
                      <RadioField value={folder.id} label={folderDisplayName(folder)} />
                    </div>
                  ))}
                </RadioGroup>
              </div>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('reports.duplicate.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={() => void save()} disabled={!canSave} data-testid="reports-duplicate-submit">
            {saving ? t('reports.duplicate.saving', 'Duplicating…') : t('reports.duplicate.submit', 'Duplicate')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default DuplicateDialog

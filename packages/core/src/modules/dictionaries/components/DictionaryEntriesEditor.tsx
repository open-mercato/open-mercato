"use client"

import * as React from 'react'
import { Plus, Pencil, Trash2, RefreshCw, Languages } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { notifyForbiddenAccess } from '@open-mercato/ui/backend/utils/api'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useQueryClient } from '@tanstack/react-query'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { AppearanceSelector, useAppearanceState } from './AppearanceSelector'
import { renderDictionaryColor, renderDictionaryIcon } from './dictionaryAppearance'
import {
  invalidateDictionaryEntries,
  useDictionaryEntries,
} from './hooks/useDictionaryEntries'
import type { DictionaryEntryRecord } from './hooks/useDictionaryEntries'
import {
  DialogDescription,
} from '@open-mercato/ui/primitives/dialog'
import { TranslationManager } from '@open-mercato/core/modules/translations/components/TranslationManager'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('dictionaries').child({ component: 'DictionaryEntriesEditor' })

type Entry = DictionaryEntryRecord

function readForbiddenPermissionHints(error: unknown) {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 403) return null
  const { requiredFeatures, requiredRoles } = error as { requiredFeatures?: unknown; requiredRoles?: unknown }
  const features = Array.isArray(requiredFeatures) ? requiredFeatures.filter((feature) => typeof feature === 'string') : []
  const roles = Array.isArray(requiredRoles) ? requiredRoles.filter((role) => typeof role === 'string') : []
  return features.length || roles.length ? { requiredFeatures: features, requiredRoles: roles } : null
}

function writeDictionaryEntry(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: string) {
  const headers: Record<string, string> = { 'x-om-forbidden-redirect': '0' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  return apiCallOrThrow(path, { method, headers, body })
}

/**
 * Message the server sent with a rejected write (for example a command interceptor or
 * mutation guard answering 422 with `{ error }`), or `null` when the failure carries none.
 * Only business rejections are trusted (403, 404, 409, 422). Other answers keep the localized
 * flash message: a 5xx body holds a generic fallback, a 400 carries the untranslated
 * "Invalid input" with zod `details`, and a 401 is handled by the session.
 */
const SERVER_MESSAGE_STATUSES = new Set([403, 404, 409, 422])

function readServerRejectionMessage(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null
  const { status, error, details } = err as { status?: unknown; error?: unknown; details?: unknown }
  if (typeof status !== 'number' || !SERVER_MESSAGE_STATUSES.has(status)) return null
  if (details !== undefined) return null
  if (typeof error !== 'string') return null
  const message = error.trim()
  return message.length > 0 ? message : null
}

function flashDictionaryWriteError(error: unknown, fallback: string, requestScope: number) {
  const permissionHints = readForbiddenPermissionHints(error)
  if (permissionHints) {
    if (requestScope === getCurrentOrganizationScopeVersion()) notifyForbiddenAccess(permissionHints)
    return
  }
  flash(readServerRejectionMessage(error) ?? fallback, 'error')
}

type DictionaryEntriesEditorProps = {
  dictionaryId: string
  dictionaryName: string
  readOnly?: boolean
}

type FormState = {
  id?: string | null
  value: string
  label: string
  color: string | null
  icon: string | null
  updatedAt?: string | null
}

export function DictionaryEntriesEditor({ dictionaryId, dictionaryName, readOnly = false }: DictionaryEntriesEditorProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const readOnlyMessage = t('dictionaries.config.entries.readOnly', 'Inherited dictionaries are managed at the parent organization.')
  const queryClient = useQueryClient()
  const scopeVersion = useOrganizationScopeVersion()
  const dictionaryQuery = useDictionaryEntries(dictionaryId, scopeVersion)
  const entries = React.useMemo<Entry[]>(() => dictionaryQuery.data?.fullEntries ?? [], [dictionaryQuery.data?.fullEntries])
  const isInitialLoading = dictionaryQuery.isLoading
  const loadError = dictionaryQuery.isError
    ? t('dictionaries.config.entries.error.load', 'Failed to load dictionary entries.')
    : null
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [isDeleting, setIsDeleting] = React.useState(false)
  const [isSaving, setIsSaving] = React.useState(false)
  const [formState, setFormState] = React.useState<FormState>(() => ({
    value: '',
    label: '',
    color: null,
    icon: null,
  }))
  const [errors, setErrors] = React.useState<{ value?: string; label?: string }>({})
  const [translateEntry, setTranslateEntry] = React.useState<Entry | null>(null)
  const appearance = useAppearanceState(formState.icon, formState.color)
  const mutationContextId = React.useMemo(
    () => `dictionaries:dictionary_entry:${dictionaryId}`,
    [dictionaryId],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId?: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const resetForm = React.useCallback(() => {
    setFormState({ value: '', label: '', color: null, icon: null })
    appearance.setColor(null)
    appearance.setIcon(null)
    setErrors({})
  }, [appearance])

  const openDialog = React.useCallback(
    (entry?: Entry) => {
      if (readOnly) {
        flash(readOnlyMessage, 'info')
        return
      }
      if (entry) {
        setFormState({
          id: entry.id,
          value: entry.value,
          label: entry.label,
          color: entry.color ?? null,
          icon: entry.icon ?? null,
          updatedAt: entry.updatedAt ?? null,
        })
        appearance.setColor(entry.color ?? null)
        appearance.setIcon(entry.icon ?? null)
      } else {
        resetForm()
      }
      setErrors({})
      setDialogOpen(true)
    },
    [appearance, readOnly, readOnlyMessage, resetForm],
  )

  const closeDialog = React.useCallback(() => {
    setDialogOpen(false)
    resetForm()
    setErrors({})
  }, [resetForm])

  const handleSave = React.useCallback(async () => {
    if (readOnly) {
      flash(readOnlyMessage, 'info')
      return
    }
    const trimmedValue = formState.value.trim()
    const trimmedLabel = formState.label.trim()
    const nextErrors: { value?: string } = {}
    if (!trimmedValue) {
      nextErrors.value = t('dictionaries.config.entries.error.required', 'Value is required.')
    }
    if (nextErrors.value) {
      setErrors(nextErrors)
      return
    }
    setErrors({})
    const requestScope = getCurrentOrganizationScopeVersion()
    setIsSaving(true)
    try {
      const payload = {
        value: trimmedValue,
        label: trimmedLabel || trimmedValue,
        color: appearance.color,
        icon: appearance.icon,
      }
      if (formState.id) {
        const entryId = formState.id
        const expectedUpdatedAt = formState.updatedAt
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(
              buildOptimisticLockHeader(expectedUpdatedAt),
              () => writeDictionaryEntry(`/api/dictionaries/${dictionaryId}/entries/${entryId}`, 'PATCH', JSON.stringify(payload)),
            ),
          context: {
            formId: mutationContextId,
            resourceKind: 'dictionaries.dictionary_entry',
            resourceId: entryId,
            retryLastMutation,
          },
          mutationPayload: payload,
        })
        flash(t('dictionaries.config.entries.success.update', 'Dictionary entry updated.'), 'success')
      } else {
        await runMutation({
          operation: () => writeDictionaryEntry(`/api/dictionaries/${dictionaryId}/entries`, 'POST', JSON.stringify(payload)),
          context: {
            formId: mutationContextId,
            resourceKind: 'dictionaries.dictionary_entry',
            retryLastMutation,
          },
          mutationPayload: payload,
        })
        flash(t('dictionaries.config.entries.success.create', 'Dictionary entry created.'), 'success')
      }
      await invalidateDictionaryEntries(queryClient, dictionaryId)
      setDialogOpen(false)
      setFormState({ value: '', label: '', color: null, icon: null })
      appearance.setColor(null)
      appearance.setIcon(null)
      setErrors({})
    } catch (err) {
      if (surfaceRecordConflict(err, t)) {
        return
      }
      logger.error('Failed to save dictionary entry', { err })
      reportTelemetryError(err, { module: 'dictionaries', code: 'dictionaries.entry_save_failed' })
      flashDictionaryWriteError(
        err,
        t('dictionaries.config.entries.error.save', 'Failed to save dictionary entry.'),
        requestScope,
      )
    } finally {
      setIsSaving(false)
    }
  }, [appearance, dictionaryId, formState.id, formState.label, formState.updatedAt, formState.value, mutationContextId, queryClient, readOnly, readOnlyMessage, runMutation, retryLastMutation, t])

  const handleDelete = React.useCallback(
    async (entry: Entry) => {
      if (readOnly) {
        flash(readOnlyMessage, 'info')
        return
      }
      if (!entry.id) return
      const confirmDelete = await confirm({
        title: t('dictionaries.config.entries.delete.confirm', 'Delete "{{value}}"?', { value: entry.label || entry.value }),
        variant: 'destructive',
      })
      if (!confirmDelete) return
      const requestScope = getCurrentOrganizationScopeVersion()
      setIsDeleting(true)
      try {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(
              buildOptimisticLockHeader(entry.updatedAt),
              () => writeDictionaryEntry(`/api/dictionaries/${dictionaryId}/entries/${entry.id}`, 'DELETE'),
            ),
          context: {
            formId: mutationContextId,
            resourceKind: 'dictionaries.dictionary_entry',
            resourceId: entry.id,
            retryLastMutation,
          },
          mutationPayload: { id: entry.id },
        })
        await invalidateDictionaryEntries(queryClient, dictionaryId)
        flash(t('dictionaries.config.entries.success.delete', 'Dictionary entry deleted.'), 'success')
      } catch (err) {
        // Route a concurrent-edit 409 through the single conflict surface (matching
        // the entry save path); fall back to a flash for any other delete failure.
        if (surfaceRecordConflict(err, t)) {
          return
        }
        logger.error('Failed to delete dictionary entry', { err })
        reportTelemetryError(err, { module: 'dictionaries', code: 'dictionaries.entry_delete_failed' })
        flashDictionaryWriteError(
          err,
          t('dictionaries.config.entries.error.delete', 'Failed to delete dictionary entry.'),
          requestScope,
        )
      } finally {
        setIsDeleting(false)
      }
    },
    [confirm, dictionaryId, mutationContextId, queryClient, readOnly, readOnlyMessage, runMutation, retryLastMutation, t],
  )

  const tableContent = React.useMemo(() => {
    if (isInitialLoading) {
      return (
        <TableRow>
          <TableCell colSpan={4} className="py-8 text-center text-sm text-muted-foreground">
            <Spinner className="mx-auto mb-2 h-5 w-5" />
            {t('dictionaries.config.entries.loading', 'Loading entries…')}
          </TableCell>
        </TableRow>
      )
    }
    if (loadError) {
      return (
        <TableRow>
          <TableCell colSpan={4} className="py-6 text-center text-sm text-destructive">
            {loadError}
          </TableCell>
        </TableRow>
      )
    }
    if (!entries.length) {
      return (
        <TableRow>
          <TableCell colSpan={4} className="py-6 text-center text-sm text-muted-foreground">
            {t('dictionaries.config.entries.empty', 'No entries yet.')}
          </TableCell>
        </TableRow>
      )
    }
    return entries.map((entry) => (
        <TableRow key={entry.id}>
          <TableCell className="font-medium">{entry.value}</TableCell>
          <TableCell>{entry.label}</TableCell>
          <TableCell>
            {entry.icon || entry.color ? (
              <span className="inline-flex items-center gap-2">
                {renderDictionaryIcon(entry.icon)}
                {renderDictionaryColor(entry.color)}
              </span>
            ) : (
              <span className="text-sm text-muted-foreground">{t('dictionaries.config.entries.appearance.none', 'None')}</span>
            )}
          </TableCell>
          <TableCell className="flex items-center gap-2">
            {readOnly ? (
              <span className="text-xs text-muted-foreground">
                {t('dictionaries.config.entries.readOnlyActions', 'Managed in parent organization')}
              </span>
            ) : (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`${t('ui.actions.edit', 'Edit')} ${entry.label ?? entry.value}`}
                  onClick={() => openDialog(entry)}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => setTranslateEntry(entry)}
                  title={t('dictionaries.config.entries.actions.translate', 'Translate')}
                >
                  <Languages className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`${t('ui.actions.delete', 'Delete')} ${entry.label ?? entry.value}`}
                  onClick={() => handleDelete(entry)}
                  disabled={isDeleting}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </>
            )}
          </TableCell>
      </TableRow>
      ))
  }, [entries, handleDelete, isDeleting, isInitialLoading, loadError, openDialog, readOnly, t])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{dictionaryName}</h2>
          <p className="text-sm text-muted-foreground">
            {readOnly
              ? readOnlyMessage
              : t('dictionaries.config.entries.subtitle', 'Manage reusable values and appearance for this dictionary.')}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              dictionaryQuery.refetch().catch(() => {})
            }}
          >
            <RefreshCw className="mr-2 h-4 w-4" />
            {t('dictionaries.config.entries.actions.refresh', 'Refresh')}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => openDialog()}
            disabled={readOnly}
            title={readOnly ? readOnlyMessage : undefined}
          >
            <Plus className="mr-2 h-4 w-4" />
            {t('dictionaries.config.entries.actions.add', 'Add entry')}
          </Button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-48">{t('dictionaries.config.entries.columns.value', 'Value')}</TableHead>
              <TableHead className="w-48">{t('dictionaries.config.entries.columns.label', 'Label')}</TableHead>
              <TableHead>{t('dictionaries.config.entries.columns.appearance', 'Appearance')}</TableHead>
              <TableHead className="w-32 text-right">{t('dictionaries.config.entries.columns.actions', 'Actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>{tableContent}</TableBody>
        </Table>
      </div>

      <Dialog open={dialogOpen} onOpenChange={(open) => (!open ? closeDialog() : undefined)}>
        <DialogContent
          aria-modal="true"
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !isSaving) {
              event.preventDefault()
              void handleSave()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {formState.id
                ? t('dictionaries.config.entries.dialog.editTitle', 'Edit dictionary entry')
                : t('dictionaries.config.entries.dialog.addTitle', 'Add dictionary entry')}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="dictionary-entry-value" className="text-sm font-medium">
                {t('dictionaries.config.entries.dialog.valueLabel', 'Value')}
                <span className="ml-1 text-destructive">*</span>
              </label>
              <Input
                id="dictionary-entry-value"
                type="text"
                value={formState.value}
                onChange={(event) => {
                  const nextValue = event.target.value
                  setFormState((prev) => ({ ...prev, value: nextValue }))
                  if (errors.value) {
                    setErrors((prev) => ({ ...prev, value: undefined }))
                  }
                }}
                aria-required="true"
                aria-invalid={errors.value ? 'true' : 'false'}
                aria-describedby={errors.value ? 'dictionary-entry-value-error' : undefined}
              />
              {errors.value ? (
                <p id="dictionary-entry-value-error" className="text-xs text-destructive">
                  {errors.value}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <label htmlFor="dictionary-entry-label" className="text-sm font-medium">
                {t('dictionaries.config.entries.dialog.labelLabel', 'Label')}
              </label>
              <Input
                id="dictionary-entry-label"
                type="text"
                value={formState.label}
                onChange={(event) => setFormState((prev) => ({ ...prev, label: event.target.value }))}
                placeholder={t('dictionaries.config.entries.dialog.labelPlaceholder', 'Display name shown in UI')}
              />
            </div>
            <AppearanceSelector
              icon={appearance.icon}
              color={appearance.color}
              previewLabel={formState.label.trim() || formState.value.trim()}
              onIconChange={(next) => {
                appearance.setIcon(next)
                setFormState((prev) => ({ ...prev, icon: next }))
              }}
              onColorChange={(next) => {
                appearance.setColor(next)
                setFormState((prev) => ({ ...prev, color: next }))
              }}
              labels={{
                colorLabel: t('dictionaries.config.entries.dialog.colorLabel', 'Color'),
                colorHelp: t('dictionaries.config.entries.dialog.colorHelp', 'Pick a highlight color for this entry.'),
                colorClearLabel: t('dictionaries.config.entries.dialog.colorClear', 'Remove color'),
                iconLabel: t('dictionaries.config.entries.dialog.iconLabel', 'Icon or emoji'),
                iconPlaceholder: t('dictionaries.config.entries.dialog.iconPlaceholder', 'Type an emoji or icon token.'),
                iconPickerTriggerLabel: t('dictionaries.config.entries.dialog.iconBrowse', 'Browse icons and emoji'),
                iconSearchPlaceholder: t('dictionaries.config.entries.dialog.iconSearchPlaceholder', 'Search icons or emojis…'),
                iconSearchEmptyLabel: t('dictionaries.config.entries.dialog.iconSearchEmpty', 'No icons match your search.'),
                iconSuggestionsLabel: t('dictionaries.config.entries.dialog.iconSuggestions', 'Suggestions'),
                iconClearLabel: t('dictionaries.config.entries.dialog.iconClear', 'Remove icon'),
                previewEmptyLabel: t('dictionaries.config.entries.dialog.previewEmpty', 'No appearance selected'),
              }}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={closeDialog}
              disabled={isSaving}
            >
              {t('dictionaries.config.entries.dialog.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
            >
              {isSaving ? <Spinner className="mr-2 h-4 w-4" /> : null}
              {t('dictionaries.config.entries.dialog.save', 'Save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!translateEntry} onOpenChange={(open) => { if (!open) setTranslateEntry(null) }}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('translations.manager.translateEntry', 'Translate: {{label}}', { label: translateEntry?.label ?? '' })}</DialogTitle>
            <DialogDescription>
              {t('translations.manager.translateEntryDescription', 'Manage translations for this dictionary entry.')}
            </DialogDescription>
          </DialogHeader>
          {translateEntry?.id && (
            <TranslationManager
              mode="embedded"
              entityType="dictionaries:dictionary_entry"
              recordId={translateEntry.id}
              baseValues={{ label: translateEntry.label }}
              translatableFields={['label']}
            />
          )}
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </div>
  )
}

"use client"

import * as React from 'react'
import { useSearchParams, usePathname } from 'next/navigation'
import { Book, Plus, Pencil, Trash2 } from 'lucide-react'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { DictionaryEntriesEditor } from './DictionaryEntriesEditor'
import {
  DEFAULT_DICTIONARY_ENTRY_SORT_MODE,
  dictionaryEntrySortModes,
  type DictionaryEntrySortMode,
} from '../lib/entrySort'
import { DICTIONARY_KEY_PATTERN } from '../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('dictionaries').child({ component: 'DictionariesManager' })

function createDictionaryRequestError(
  call: { status: number; result: Record<string, unknown> | null },
  fallbackMessage: string,
): Error {
  const result = call.result && typeof call.result === 'object' && !Array.isArray(call.result)
    ? call.result
    : {}
  const message =
    typeof result.error === 'string' && result.error.trim().length > 0
      ? result.error.trim()
      : fallbackMessage
  return Object.assign(new Error(message), result, { message, status: call.status })
}

function readDuplicateKeyConflictMessage(err: unknown, fallback: string): string | null {
  if (!err || typeof err !== 'object') return null
  const candidate = err as { status?: unknown; code?: unknown; error?: unknown; details?: unknown }
  if (candidate.status !== 409) return null
  if (typeof candidate.code === 'string' && candidate.code.trim().length > 0) return null
  if (candidate.details !== undefined) return null
  const serverMessage = typeof candidate.error === 'string' ? candidate.error.trim() : ''
  return serverMessage || fallback
}

export type DictionarySummary = {
  id: string
  key: string
  name: string
  description?: string | null
  isSystem?: boolean
  isActive?: boolean
  entrySortMode: DictionaryEntrySortMode
  organizationId: string
  isInherited: boolean
  managerVisibility: 'default' | 'hidden'
  updatedAt?: string | null
}

type DialogState = {
  mode: 'create' | 'edit'
  dictionary?: DictionarySummary
}

type DictionaryFormState = {
  key: string
  name: string
  description: string
  entrySortMode: DictionaryEntrySortMode
}

export function DictionariesManager() {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const [items, setItems] = React.useState<DictionarySummary[]>([])
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [dialog, setDialog] = React.useState<DialogState | null>(null)
  const [form, setForm] = React.useState<DictionaryFormState>({
    key: '',
    name: '',
    description: '',
    entrySortMode: DEFAULT_DICTIONARY_ENTRY_SORT_MODE,
  })
  const [errors, setErrors] = React.useState<{ key?: string; name?: string }>({})
  const [submitting, setSubmitting] = React.useState(false)
  const [deleting, setDeleting] = React.useState<string | null>(null)
  const selectionFromQueryApplied = React.useRef(false)
  const keyInputRef = React.useRef<HTMLInputElement | null>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId?: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'dictionaries:dictionary',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const inheritedManageMessage = t('dictionaries.config.error.inheritedManage', 'Inherited dictionaries must be managed at the parent organization.')
  const requestedDictionaryId = searchParams?.get('dictionaryId') ?? null
  const requestedDictionaryKey = searchParams?.get('key')?.trim().toLowerCase() ?? null
  const entrySortOptions = React.useMemo(
    () => dictionaryEntrySortModes.map((mode) => ({
      value: mode,
      label:
        mode === 'label_asc'
          ? t('dictionaries.config.sortModes.labelAsc', 'A to Z')
          : mode === 'label_desc'
            ? t('dictionaries.config.sortModes.labelDesc', 'Z to A')
            : mode === 'value_asc'
              ? t('dictionaries.config.sortModes.valueAsc', 'Value A to Z')
              : mode === 'value_desc'
                ? t('dictionaries.config.sortModes.valueDesc', 'Value Z to A')
                : mode === 'created_at_asc'
                  ? t('dictionaries.config.sortModes.createdAtAsc', 'Oldest first')
                  : t('dictionaries.config.sortModes.createdAtDesc', 'Newest first'),
    })),
    [t],
  )

  const loadDictionaries = React.useCallback(async () => {
    setLoading(true)
    try {
      const call = await apiCall<{ items?: unknown[]; error?: string }>('/api/dictionaries')
      if (!call.ok) {
        throw new Error(typeof call.result?.error === 'string' ? call.result.error : 'Failed to load dictionaries')
      }
      const resultItems = Array.isArray(call.result?.items) ? call.result!.items : []
      const list: DictionarySummary[] = Array.isArray(resultItems)
        ? resultItems.map((item: any): DictionarySummary => ({
            id: String(item.id),
            key: String(item.key),
            name: String(item.name ?? item.key),
            description: typeof item.description === 'string' ? item.description : null,
            isSystem: Boolean(item.isSystem),
            isActive: item.isActive !== false,
            entrySortMode: dictionaryEntrySortModes.includes(item.entrySortMode as DictionaryEntrySortMode)
              ? (item.entrySortMode as DictionaryEntrySortMode)
              : DEFAULT_DICTIONARY_ENTRY_SORT_MODE,
            organizationId: typeof item.organizationId === 'string' ? item.organizationId : '',
            isInherited: item.isInherited === true,
            managerVisibility:
              item.managerVisibility === 'hidden' ? 'hidden' : 'default',
            updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
          }))
        : []
      const filtered = list.filter((dictionary: DictionarySummary) => dictionary.managerVisibility !== 'hidden')
      setItems(filtered)
      setSelectedId((current) => {
        if (current && filtered.some((dict: DictionarySummary) => dict.id === current)) {
          return current
        }
        return filtered.length ? filtered[0].id : null
      })
    } catch (err) {
      logger.error('Failed to load dictionaries', { err })
      flash(t('dictionaries.config.error.load', 'Failed to load dictionaries.'), 'error')
    } finally {
      setLoading(false)
    }
  }, [t])

  React.useEffect(() => {
    loadDictionaries().catch(() => {})
  }, [loadDictionaries])

  React.useEffect(() => {
    if (selectionFromQueryApplied.current) return
    if (!items.length) return
    if (!requestedDictionaryId && !requestedDictionaryKey) return
    if (requestedDictionaryId) {
      const match = items.find((dictionary) => dictionary.id === requestedDictionaryId)
      if (match && selectedId !== match.id) {
        setSelectedId(match.id)
      }
      selectionFromQueryApplied.current = true
      return
    }
    if (requestedDictionaryKey) {
      const match = items.find((dictionary) => dictionary.key.toLowerCase() === requestedDictionaryKey)
      if (match && selectedId !== match.id) {
        setSelectedId(match.id)
      }
      selectionFromQueryApplied.current = true
    }
  }, [items, requestedDictionaryId, requestedDictionaryKey, selectedId])

  const openCreateDialog = React.useCallback(() => {
    setForm({
      key: '',
      name: '',
      description: '',
      entrySortMode: DEFAULT_DICTIONARY_ENTRY_SORT_MODE,
    })
    setDialog({ mode: 'create' })
    setErrors({})
  }, [])

  const openEditDialog = React.useCallback((dictionary: DictionarySummary) => {
    if (dictionary.isInherited) {
      flash(inheritedManageMessage, 'info')
      return
    }
    setForm({
      key: dictionary.key,
      name: dictionary.name,
      description: dictionary.description ?? '',
      entrySortMode: dictionary.entrySortMode,
    })
    setDialog({ mode: 'edit', dictionary })
    setErrors({})
  }, [inheritedManageMessage])

  const closeDialog = React.useCallback(() => {
    setDialog(null)
    setForm({
      key: '',
      name: '',
      description: '',
      entrySortMode: DEFAULT_DICTIONARY_ENTRY_SORT_MODE,
    })
    setErrors({})
  }, [])

  const handleSubmit = React.useCallback(async () => {
    if (!dialog) return
    if (dialog.mode === 'edit' && dialog.dictionary?.isInherited) {
      flash(inheritedManageMessage, 'info')
      return
    }
    const trimmedKey = form.key.trim()
    const trimmedName = form.name.trim()
    const nextErrors: { key?: string; name?: string } = {}
    if (!trimmedKey) {
      nextErrors.key = t('dictionaries.config.dialog.keyErrorRequired', 'Key is required.')
    } else if (trimmedKey.length > 100) {
      nextErrors.key = t('dictionaries.config.dialog.keyErrorLength', 'Key must be at most 100 characters long.')
    } else if (!DICTIONARY_KEY_PATTERN.test(trimmedKey)) {
      nextErrors.key = t('dictionaries.config.dialog.keyErrorPattern', 'Use lowercase letters, numbers, hyphen, underscore, or a dot between segments.')
    }
    if (!trimmedName) {
      nextErrors.name = t('dictionaries.config.dialog.nameErrorRequired', 'Name is required.')
    }
    if (nextErrors.key || nextErrors.name) {
      setErrors(nextErrors)
      return
    }
    setErrors({})
    setSubmitting(true)
    try {
      const description = form.description.trim()
      const payload = {
        key: trimmedKey,
        name: trimmedName,
        description: dialog.mode === 'create'
          ? description || undefined
          : description === (dialog.dictionary?.description ?? '') ? undefined : description || null,
        entrySortMode: form.entrySortMode,
      }
      if (dialog.mode === 'create') {
        await runMutation({
          operation: async () => {
            const call = await apiCall<Record<string, unknown>>('/api/dictionaries', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            })
            if (!call.ok) {
              throw createDictionaryRequestError(call, 'Failed to create dictionary')
            }
            return call
          },
          context: {
            formId: 'dictionaries:dictionary',
            resourceKind: 'dictionaries.dictionary',
            retryLastMutation,
          },
          mutationPayload: payload,
        })
        flash(t('dictionaries.config.success.create', 'Dictionary created.'), 'success')
      } else if (dialog.dictionary) {
        const dictionaryId = dialog.dictionary.id
        const expectedUpdatedAt = dialog.dictionary.updatedAt
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(
              buildOptimisticLockHeader(expectedUpdatedAt),
              async () => {
                const call = await apiCall<Record<string, unknown>>(`/api/dictionaries/${dictionaryId}`, {
                  method: 'PATCH',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(payload),
                })
                if (!call.ok) {
                  throw createDictionaryRequestError(call, 'Failed to update dictionary')
                }
                return call
              },
            ),
          context: {
            formId: 'dictionaries:dictionary',
            resourceKind: 'dictionaries.dictionary',
            resourceId: dictionaryId,
            retryLastMutation,
          },
          mutationPayload: payload,
        })
        flash(t('dictionaries.config.success.update', 'Dictionary updated.'), 'success')
      }
      closeDialog()
      await loadDictionaries()
      setErrors({})
    } catch (err) {
      if (surfaceRecordConflict(err, t)) {
        return
      }
      const duplicateKeyMessage = readDuplicateKeyConflictMessage(
        err,
        t('dictionaries.errors.duplicate', 'A dictionary with this key already exists'),
      )
      if (duplicateKeyMessage) {
        setErrors((prev) => ({ ...prev, key: duplicateKeyMessage }))
        if (dialog.mode === 'create') {
          keyInputRef.current?.focus()
        }
        flash(duplicateKeyMessage, 'error')
        return
      }
      logger.error('Failed to save dictionary', { err })
      flash(t('dictionaries.config.error.save', 'Failed to save dictionary.'), 'error')
    } finally {
      setSubmitting(false)
    }
  }, [closeDialog, dialog, form.description, form.entrySortMode, form.key, form.name, inheritedManageMessage, loadDictionaries, runMutation, retryLastMutation, t])

  const handleDelete = React.useCallback(
    async (dictionary: DictionarySummary) => {
      if (dictionary.isInherited) {
        flash(inheritedManageMessage, 'info')
        return
      }
      if (dictionary.isSystem) {
        flash(t('dictionaries.config.error.system', 'System dictionaries cannot be deleted.'), 'error')
        return
      }
      const rawConfirm = t('dictionaries.config.delete.confirm', { name: dictionary.name })
      const confirmMessage = rawConfirm && rawConfirm !== 'dictionaries.config.delete.confirm'
        ? rawConfirm
        : `Delete dictionary "${dictionary.name}"?`
      const confirmed = await confirm({
        title: confirmMessage,
        variant: 'destructive',
      })
      if (!confirmed) return
      setDeleting(dictionary.id)
      try {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(
              buildOptimisticLockHeader(dictionary.updatedAt),
              async () => {
                const call = await apiCall<Record<string, unknown>>(`/api/dictionaries/${dictionary.id}`, { method: 'DELETE' })
                if (!call.ok) {
                  throw createDictionaryRequestError(call, 'Failed to delete dictionary')
                }
                return call
              },
            ),
          context: {
            formId: 'dictionaries:dictionary',
            resourceKind: 'dictionaries.dictionary',
            resourceId: dictionary.id,
            retryLastMutation,
          },
          mutationPayload: { id: dictionary.id },
        })
        flash(t('dictionaries.config.success.delete', 'Dictionary deleted.'), 'success')
        await loadDictionaries()
      } catch (err) {
        if (surfaceRecordConflict(err, t)) {
          return
        }
        logger.error('Failed to delete dictionary', { err })
        flash(t('dictionaries.config.error.delete', 'Failed to delete dictionary.'), 'error')
      } finally {
        setDeleting(null)
      }
    },
    [confirm, inheritedManageMessage, loadDictionaries, runMutation, retryLastMutation, t],
  )

  const selectedDictionary = items.find((item) => item.id === selectedId) ?? null

  // Publish the open dictionary's record context to the AppShell-owned
  // `backend:record:current` mount so the enterprise record_locks widget resolves
  // `dictionaries.dictionary` + id while the manager is open. Editing here is
  // inline/dialog-driven (not a `[id]` detail route or a CrudForm with a stable
  // `injectionSpotId`), so mounting presence on the manager keyed to the selected
  // dictionary is the simplest place to hold the lock — it mirrors the
  // `dictionaries.dictionary` resourceKind the dictionary PATCH route guards on.
  // Cleared automatically when no dictionary is selected or on unmount.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'dictionaries.dictionary',
      resourceId: selectedDictionary?.id ?? null,
      updatedAt: selectedDictionary?.updatedAt ?? null,
      data: (selectedDictionary ?? null) as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  return (
    <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
      <div className="min-w-0 rounded-lg border bg-card p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">
            {t('dictionaries.config.list.title', 'Dictionaries')}
          </h2>
          <Button type="button" size="sm" onClick={openCreateDialog}>
            <Plus className="mr-2 h-4 w-4" />
            {t('dictionaries.config.list.add', 'New dictionary')}
          </Button>
        </div>
        <div className="mt-4 space-y-2">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner className="h-4 w-4" />
              {t('dictionaries.config.list.loading', 'Loading dictionaries…')}
            </div>
          ) : items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('dictionaries.config.list.empty', 'No dictionaries yet. Create one to get started.')}
            </p>
          ) : (
            <ul className="space-y-1">
              {items.map((dictionary) => (
                <li key={dictionary.id}>
                  <div
                    className={`flex w-full items-center justify-between gap-2 rounded border px-3 py-2 text-sm transition ${
                      dictionary.id === selectedId ? 'border-primary bg-primary/5 text-primary' : 'border-border hover:bg-muted'
                    }`}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      aria-pressed={dictionary.id === selectedId}
                      className="h-auto min-w-0 flex-1 justify-start whitespace-normal p-0 text-left font-normal hover:bg-transparent"
                      onClick={() => setSelectedId(dictionary.id)}
                    >
                      <span className="block min-w-0">
                        <span className="flex items-center gap-2 font-medium">
                          <span>{dictionary.name}</span>
                          {dictionary.isInherited ? (
                            <span className="rounded-full border border-border px-2 py-0.5 text-overline font-normal uppercase tracking-wide text-muted-foreground">
                              {t('dictionaries.config.list.inherited', 'Inherited')}
                            </span>
                          ) : null}
                        </span>
                        <span className="block text-xs text-muted-foreground">{dictionary.key}</span>
                      </span>
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={dictionary.isInherited}
                        title={dictionary.isInherited ? inheritedManageMessage : undefined}
                        aria-label={t('dictionaries.config.list.actions.edit', 'Edit {{name}}', { name: dictionary.name })}
                        onClick={() => openEditDialog(dictionary)}
                      >
                        <Pencil className="h-4 w-4" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        disabled={dictionary.isInherited || deleting === dictionary.id}
                        title={dictionary.isInherited ? inheritedManageMessage : undefined}
                        aria-label={t('dictionaries.config.list.actions.delete', 'Delete {{name}}', { name: dictionary.name })}
                        onClick={() => handleDelete(dictionary)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="min-w-0">
        {selectedDictionary ? (
          <DictionaryEntriesEditor
            dictionaryId={selectedDictionary.id}
            dictionaryName={selectedDictionary.name}
            readOnly={selectedDictionary.isInherited}
          />
        ) : (
          <EmptyState
            icon={<Book className="h-8 w-8" aria-hidden="true" />}
            title={t('dictionaries.config.entries.placeholder', 'Select a dictionary to manage its entries.')}
            className="h-full"
          />
        )}
      </div>

      <Dialog open={dialog != null} onOpenChange={(open) => (open ? undefined : closeDialog())}>
        <DialogContent
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !submitting) {
              event.preventDefault()
              void handleSubmit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {dialog?.mode === 'create'
                ? t('dictionaries.config.dialog.createTitle', 'Create dictionary')
                : t('dictionaries.config.dialog.editTitle', 'Edit dictionary')}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="dictionary-key" className="text-sm font-medium">{t('dictionaries.config.dialog.keyLabel', 'Key')}</label>
              <input
                ref={keyInputRef}
                id="dictionary-key"
                value={form.key}
                onChange={(event) => {
                  const next = event.target.value
                  setForm((prev) => ({ ...prev, key: next }))
                  if (errors.key) setErrors((prev) => ({ ...prev, key: undefined }))
                }}
                placeholder={t('dictionaries.config.dialog.keyPlaceholder', 'slug_name')}
                disabled={dialog?.mode === 'edit'}
                className={`w-full rounded border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:bg-muted ${errors.key ? 'border-destructive focus-visible:ring-destructive' : ''}`}
                aria-invalid={errors.key ? 'true' : 'false'}
                aria-describedby="dictionary-key-hint"
              />
              <p
                id="dictionary-key-hint"
                className={`text-xs ${errors.key ? 'text-destructive' : 'text-muted-foreground'}`}
              >
                {errors.key ?? t('dictionaries.config.dialog.keyHint', 'Use lowercase letters, numbers, hyphen, underscore, or a dot between segments.')}
              </p>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('dictionaries.config.dialog.nameLabel', 'Name')}</label>
              <input
                value={form.name}
                onChange={(event) => {
                  const next = event.target.value
                  setForm((prev) => ({ ...prev, name: next }))
                  if (errors.name) setErrors((prev) => ({ ...prev, name: undefined }))
                }}
                placeholder={t('dictionaries.config.dialog.namePlaceholder', 'Display name')}
                className={`w-full rounded border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${errors.name ? 'border-destructive focus-visible:ring-destructive' : ''}`}
                aria-invalid={errors.name ? 'true' : 'false'}
              />
              {errors.name ? (
                <p className="text-xs text-destructive">{errors.name}</p>
              ) : null}
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('dictionaries.config.dialog.descriptionLabel', 'Description')}</label>
              <textarea
                value={form.description}
                onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
                className="min-h-[120px] w-full rounded border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                placeholder={t('dictionaries.config.dialog.descriptionPlaceholder', 'Explain how this dictionary is used (optional).')}
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('dictionaries.config.dialog.entrySortModeLabel', 'Entry sort order')}</label>
              <Select
                value={form.entrySortMode}
                onValueChange={(next) => setForm((prev) => ({
                  ...prev,
                  entrySortMode: dictionaryEntrySortModes.includes(next as DictionaryEntrySortMode)
                    ? (next as DictionaryEntrySortMode)
                    : DEFAULT_DICTIONARY_ENTRY_SORT_MODE,
                }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {entrySortOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('dictionaries.config.dialog.entrySortModeHelp', 'Controls the order returned by dictionary entry APIs and dropdowns.')}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={closeDialog} disabled={submitting}>
              {t('dictionaries.config.dialog.cancel', 'Cancel')}
            </Button>
            <Button type="button" onClick={handleSubmit} disabled={submitting}>
              {submitting ? <Spinner className="mr-2 h-4 w-4" /> : null}
              {t('dictionaries.config.dialog.save', 'Save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </div>
  )
}

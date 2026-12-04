"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  normalizeCompanyLinkType,
  type CompanyLinkDependencyType,
  type CompanyLinkTypeOption,
} from './detail/companyLinkTypes'

type DialogState = { mode: 'create' } | { mode: 'edit'; entry: CompanyLinkTypeOption }

type FormState = {
  name: string
  dependencyType: CompanyLinkDependencyType
  parentLabel: string
  childLabel: string
}

const EMPTY_FORM: FormState = { name: '', dependencyType: 'equal', parentLabel: '', childLabel: '' }

const ENDPOINT = '/api/customers/company-link-types'

export default function CompanyLinkTypeSettings(): React.ReactElement {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [types, setTypes] = React.useState<CompanyLinkTypeOption[]>([])
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [dialog, setDialog] = React.useState<DialogState | null>(null)
  const [form, setForm] = React.useState<FormState>(EMPTY_FORM)
  const [submitting, setSubmitting] = React.useState(false)

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'customers-company-link-type-settings',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo(
    () => ({ formId: 'customers-company-link-type-settings', resourceKind: 'customers.company_link_type', retryLastMutation }),
    [retryLastMutation],
  )

  const loadRequestRef = React.useRef(0)

  const loadTypes = React.useCallback(async () => {
    const requestId = ++loadRequestRef.current
    setLoading(true)
    setLoadError(null)
    const loadFailed = t('customers.companyLinkTypes.errors.loadFailed', 'Failed to load relationship types.')
    try {
      const data = await readApiResultOrThrow<{ items?: unknown[] }>(`${ENDPOINT}?pageSize=100`, undefined, {
        errorMessage: loadFailed,
        fallback: { items: [] },
      })
      if (requestId !== loadRequestRef.current) return
      const items = Array.isArray(data?.items) ? data.items : []
      setTypes(items.map((item) => normalizeCompanyLinkType(item as Record<string, unknown>)))
    } catch (error) {
      if (requestId !== loadRequestRef.current) return
      setTypes([])
      setLoadError(error instanceof Error && error.message.trim() ? error.message : loadFailed)
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false)
    }
  }, [t])

  React.useEffect(() => {
    void loadTypes()
  }, [loadTypes, scopeVersion])

  const reportError = React.useCallback(
    (error: unknown, fallback: string) => {
      if (surfaceRecordConflict(error, t, { onRefresh: () => void loadTypes() })) return
      flash(error instanceof Error && error.message.trim() ? error.message : fallback, 'error')
    },
    [loadTypes, t],
  )

  const openCreate = React.useCallback(() => {
    setForm(EMPTY_FORM)
    setDialog({ mode: 'create' })
  }, [])

  const openEdit = React.useCallback((entry: CompanyLinkTypeOption) => {
    setForm({
      name: entry.name,
      dependencyType: entry.dependencyType,
      parentLabel: entry.parentLabel ?? '',
      childLabel: entry.childLabel ?? '',
    })
    setDialog({ mode: 'edit', entry })
  }, [])

  const isParentChild = form.dependencyType === 'parent_child'
  const canSubmit =
    form.name.trim().length > 0 && (!isParentChild || (form.parentLabel.trim().length > 0 && form.childLabel.trim().length > 0))

  const handleSubmit = React.useCallback(async () => {
    if (!dialog || !canSubmit || submitting) return
    const payload = {
      name: form.name.trim(),
      dependencyType: form.dependencyType,
      parentLabel: isParentChild ? form.parentLabel.trim() : null,
      childLabel: isParentChild ? form.childLabel.trim() : null,
    }
    const failure =
      dialog.mode === 'create'
        ? t('customers.companyLinkTypes.errors.createFailed', 'Failed to create the relationship type.')
        : t('customers.companyLinkTypes.errors.updateFailed', 'Failed to update the relationship type.')
    setSubmitting(true)
    try {
      await runMutation({
        operation: async () => {
          const request = () =>
            apiCall(ENDPOINT, {
              method: dialog.mode === 'create' ? 'POST' : 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(dialog.mode === 'create' ? payload : { id: dialog.entry.id, ...payload }),
            })
          const res =
            dialog.mode === 'create'
              ? await request()
              : await withScopedApiRequestHeaders(buildOptimisticLockHeader(dialog.entry.updatedAt), request)
          if (!res.ok) await raiseCrudError(res.response, failure)
        },
        context: mutationContext,
        mutationPayload: { action: dialog.mode, ...payload },
      })
      flash(
        dialog.mode === 'create'
          ? t('customers.companyLinkTypes.flash.created', 'Relationship type created')
          : t('customers.companyLinkTypes.flash.updated', 'Relationship type updated'),
        'success',
      )
      setDialog(null)
      await loadTypes()
    } catch (error) {
      reportError(error, failure)
    } finally {
      setSubmitting(false)
    }
  }, [canSubmit, dialog, form, isParentChild, loadTypes, mutationContext, reportError, runMutation, submitting, t])

  const handleDelete = React.useCallback(
    async (entry: CompanyLinkTypeOption) => {
      const confirmed = await confirm({
        title: t('customers.companyLinkTypes.confirm.deleteTitle', 'Delete relationship type'),
        text: t('customers.companyLinkTypes.confirm.deleteText', 'Delete the relationship type "{{name}}"?', { name: entry.name }),
        confirmText: t('customers.companyLinkTypes.confirm.deleteConfirm', 'Delete'),
        variant: 'destructive',
      })
      if (!confirmed) return
      const failure = t('customers.companyLinkTypes.errors.deleteFailed', 'Failed to delete the relationship type.')
      try {
        await runMutation({
          operation: async () => {
            const res = await withScopedApiRequestHeaders(buildOptimisticLockHeader(entry.updatedAt), () =>
              apiCall(ENDPOINT, {
                method: 'DELETE',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: entry.id }),
              }),
            )
            if (!res.ok) await raiseCrudError(res.response, failure)
          },
          context: mutationContext,
          mutationPayload: { action: 'delete', id: entry.id },
        })
        flash(t('customers.companyLinkTypes.flash.deleted', 'Relationship type deleted'), 'success')
        await loadTypes()
      } catch (error) {
        reportError(error, failure)
      }
    },
    [confirm, loadTypes, mutationContext, reportError, runMutation, t],
  )

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
    }
  }

  const lockedDependency = dialog?.mode === 'edit' && dialog.entry.usageCount > 0

  return (
    <section className="space-y-4 rounded-lg border bg-background p-4" data-testid="company-link-type-settings">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold">{t('customers.companyLinkTypes.title', 'Company relationship types')}</h3>
          <p className="text-sm text-muted-foreground">
            {t('customers.companyLinkTypes.description', 'Define how companies can relate to each other, for example partners or franchisor and franchisee.')}
          </p>
        </div>
        <Button size="sm" onClick={openCreate}>
          {t('customers.companyLinkTypes.actions.create', 'Add relationship type')}
        </Button>
      </div>
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="h-4 w-4" />
          {t('customers.companyLinkTypes.loading', 'Loading relationship types…')}
        </div>
      ) : loadError ? (
        <ErrorMessage
          label={loadError}
          action={(
            <Button type="button" variant="outline" size="sm" onClick={() => void loadTypes()}>
              {t('customers.companyLinks.retry', 'Retry')}
            </Button>
          )}
        />
      ) : types.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('customers.companyLinkTypes.empty', 'No relationship types yet.')}</p>
      ) : (
        <div className="divide-y divide-border rounded-md border">
          {types.map((entry) => (
            <div key={entry.id} className="flex items-center justify-between gap-3 px-3 py-2" data-testid={`company-link-type-row-${entry.id}`}>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{entry.name}</span>
                <Tag variant="neutral">
                  {entry.dependencyType === 'parent_child'
                    ? t('customers.companyLinkTypes.dependency.parentChild', 'Parent → child')
                    : t('customers.companyLinkTypes.dependency.equal', 'Equal')}
                </Tag>
                {entry.dependencyType === 'parent_child' ? (
                  <span className="text-xs text-muted-foreground">
                    {entry.parentLabel} / {entry.childLabel}
                  </span>
                ) : null}
                <span className="text-xs text-muted-foreground">
                  {t('customers.companyLinkTypes.usage', 'Used by {{count}}', { count: entry.usageCount })}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="sm" onClick={() => openEdit(entry)}>
                  {t('customers.companyLinkTypes.actions.edit', 'Edit')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  onClick={() => void handleDelete(entry)}
                >
                  {t('customers.companyLinkTypes.actions.delete', 'Delete')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open) setDialog(null) }}>
        <DialogContent onKeyDown={handleKeyDown}>
          <DialogHeader>
            <DialogTitle>
              {dialog?.mode === 'edit'
                ? t('customers.companyLinkTypes.dialog.editTitle', 'Edit relationship type')
                : t('customers.companyLinkTypes.dialog.createTitle', 'Add relationship type')}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="company-link-type-name">{t('customers.companyLinkTypes.form.name', 'Name')}</Label>
              <Input
                id="company-link-type-name"
                value={form.name}
                maxLength={150}
                autoFocus
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              />
            </div>
            <div className="space-y-2">
              <Label>{t('customers.companyLinkTypes.form.dependencyType', 'Dependency')}</Label>
              <SegmentedControl
                value={form.dependencyType}
                disabled={lockedDependency}
                aria-label={t('customers.companyLinkTypes.form.dependencyType', 'Dependency')}
                onValueChange={(value) => setForm((prev) => ({ ...prev, dependencyType: value === 'parent_child' ? 'parent_child' : 'equal' }))}
              >
                <SegmentedControlItem value="equal">{t('customers.companyLinkTypes.dependency.equal', 'Equal')}</SegmentedControlItem>
                <SegmentedControlItem value="parent_child">
                  {t('customers.companyLinkTypes.dependency.parentChild', 'Parent → child')}
                </SegmentedControlItem>
              </SegmentedControl>
              {lockedDependency ? (
                <p className="text-xs text-muted-foreground">
                  {t('customers.companyLinkTypes.form.dependencyLocked', 'The dependency cannot change while relationships use this type.')}
                </p>
              ) : null}
            </div>
            {isParentChild ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="company-link-type-parent-label">{t('customers.companyLinkTypes.form.parentLabel', 'Parent label')}</Label>
                  <Input
                    id="company-link-type-parent-label"
                    value={form.parentLabel}
                    maxLength={150}
                    placeholder={t('customers.companyLinkTypes.form.parentLabelPlaceholder', 'e.g. Franchisor')}
                    onChange={(event) => setForm((prev) => ({ ...prev, parentLabel: event.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="company-link-type-child-label">{t('customers.companyLinkTypes.form.childLabel', 'Child label')}</Label>
                  <Input
                    id="company-link-type-child-label"
                    value={form.childLabel}
                    maxLength={150}
                    placeholder={t('customers.companyLinkTypes.form.childLabelPlaceholder', 'e.g. Franchisee')}
                    onChange={(event) => setForm((prev) => ({ ...prev, childLabel: event.target.value }))}
                  />
                </div>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)} disabled={submitting}>
              {t('customers.companyLinkTypes.dialog.cancel', 'Cancel')}
            </Button>
            <Button onClick={() => void handleSubmit()} disabled={submitting || !canSubmit}>
              {submitting ? <Spinner className="mr-2 h-4 w-4" /> : null}
              {t('customers.companyLinkTypes.dialog.save', 'Save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </section>
  )
}

'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Plus } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge, type StatusMap } from '@open-mercato/ui/primitives/status-badge'
import {
  createNewVersionFromDocumentRequest,
  deleteLegalDocumentRequest,
  publishLegalDocumentRequest,
  type LegalDocumentRow,
  type LegalDocumentsListResponse,
} from './legalDocumentsApi'
import { PublicAccessSection } from './PublicAccessSection'
import { useLegalDocumentMutation } from './useLegalDocumentMutation'

const STATUS_MAP: StatusMap<'draft' | 'published'> = {
  draft: 'warning',
  published: 'success',
}

export function LegalDocumentsTableClient() {
  const t = useT()
  const router = useRouter()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [rows, setRows] = React.useState<LegalDocumentRow[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [totalPages, setTotalPages] = React.useState(1)
  const [kindFilter, setKindFilter] = React.useState('')
  const [statusFilter, setStatusFilter] = React.useState('')
  const [scopeMode, setScopeMode] = React.useState<'tenant' | 'instance'>('tenant')
  const [isInstanceScope, setIsInstanceScope] = React.useState(false)
  const [canManagePublicAccess, setCanManagePublicAccess] = React.useState(false)

  const loadDocuments = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: '50' })
      if (kindFilter) params.set('kind', kindFilter)
      if (statusFilter) params.set('status', statusFilter)
      if (scopeMode === 'instance') params.set('scope', 'instance')

      const res = await apiCall<LegalDocumentsListResponse>(`/api/content/legal-documents?${params.toString()}`)
      if (!res.ok || !res.result) {
        setError(t('content.legalDocuments.errors.loadFailed', 'Failed to load legal documents.'))
        return
      }
      setRows(res.result.items ?? [])
      setTotal(res.result.total ?? 0)
      setTotalIsCapped(res.result.totalIsCapped === true)
      setTotalPages(res.result.totalPages ?? 1)
      setIsInstanceScope(Boolean(res.result.isInstanceScope))
      setCanManagePublicAccess(Boolean(res.result.canManagePublicAccess))
    } catch {
      setError(t('content.legalDocuments.errors.loadFailed', 'Failed to load legal documents.'))
    } finally {
      setLoading(false)
    }
  }, [kindFilter, page, scopeMode, statusFilter, t])

  React.useEffect(() => {
    void loadDocuments()
  }, [loadDocuments])

  const scopeQuery = isInstanceScope ? '?scope=instance' : ''
  const mutateDocument = useLegalDocumentMutation(`content:legal-documents:list:${scopeMode}`)

  const handlePublish = React.useCallback(
    async (row: LegalDocumentRow) => {
      const confirmed = await confirm({
        title: t('content.legalDocuments.confirm.publishTitle', 'Publish version {version}?', { version: String(row.version) }),
        text: t('content.legalDocuments.confirm.publishText', 'Publishing bakes the current controller identity tokens into an immutable snapshot and activates this version. Published documents cannot be edited or deleted.'),
        confirmText: t('content.legalDocuments.confirm.publishAction', 'Publish now'),
      })
      if (!confirmed) return
      await mutateDocument({
        operation: () => publishLegalDocumentRequest({ id: row.id, updatedAt: row.updatedAt, isInstanceScope }),
        entityId: 'content:legal_document',
        recordId: row.id,
        mutationPayload: { id: row.id, expectedUpdatedAt: row.updatedAt },
        errorMessage: t('content.legalDocuments.errors.publishFailed', 'Failed to publish legal document.'),
        onConflict: loadDocuments,
        onSuccess: async () => {
          flash(t('content.legalDocuments.flash.published', 'Legal document published.'), 'success')
          await loadDocuments()
        },
      })
    },
    [confirm, isInstanceScope, loadDocuments, mutateDocument, t],
  )

  const handleNewVersion = React.useCallback(
    async (row: LegalDocumentRow) => {
      const payload = { kind: row.kind, sourceDocumentId: row.id }
      const errorMessage = t('content.legalDocuments.errors.saveFailed', 'Failed to save legal document.')
      await mutateDocument({
        operation: () => createNewVersionFromDocumentRequest({ ...payload, isInstanceScope }),
        entityId: 'content:legal_document',
        mutationPayload: payload,
        errorMessage,
        onSuccess: (result) => {
          if (!result?.id) {
            flash(errorMessage, 'error')
            return
          }
          flash(
            t('content.legalDocuments.flash.newVersionCreated', 'Created draft v{version} from previous version.', {
              version: String(result.version ?? row.version + 1),
            }),
            'success',
          )
          router.push(`/backend/content/legal-documents/${result.id}${scopeQuery}`)
        },
      })
    },
    [isInstanceScope, mutateDocument, router, scopeQuery, t],
  )

  const handleDelete = React.useCallback(
    async (row: LegalDocumentRow) => {
      const confirmed = await confirm({
        title: t('content.legalDocuments.confirm.deleteTitle', 'Delete draft version {version}?', { version: String(row.version) }),
        text: t('content.legalDocuments.confirm.deleteText', 'This soft-deletes the unpublished draft.'),
        confirmText: t('content.legalDocuments.confirm.deleteAction', 'Delete'),
        variant: 'destructive',
      })
      if (!confirmed) return
      await mutateDocument({
        operation: () => deleteLegalDocumentRequest({ id: row.id, updatedAt: row.updatedAt, isInstanceScope }),
        entityId: 'content:legal_document',
        recordId: row.id,
        mutationPayload: { id: row.id },
        errorMessage: t('content.legalDocuments.errors.deleteFailed', 'Failed to delete legal document.'),
        onConflict: loadDocuments,
        onSuccess: async () => {
          flash(t('content.legalDocuments.flash.deleted', 'Legal document draft deleted.'), 'success')
          await loadDocuments()
        },
      })
    },
    [confirm, isInstanceScope, loadDocuments, mutateDocument, t],
  )

  const columns = React.useMemo<ColumnDef<LegalDocumentRow>[]>(
    () => [
      {
        accessorKey: 'kind',
        header: t('content.legalDocuments.columns.kind', 'Document'),
        cell: ({ row }) => {
          const kind = row.original.kind
          const label =
            kind === 'privacy'
              ? t('content.legalDocuments.kinds.privacy', 'Privacy Policy')
              : kind === 'terms'
                ? t('content.legalDocuments.kinds.terms', 'Terms of Service')
                : kind
          return (
            <Link
              href={`/backend/content/legal-documents/${row.original.id}${scopeQuery}`}
              className="font-medium text-foreground hover:text-primary hover:underline"
            >
              {label}
            </Link>
          )
        },
      },
      {
        accessorKey: 'version',
        header: t('content.legalDocuments.columns.version', 'Version'),
        cell: ({ row }) => <span className="font-mono text-sm">v{row.original.version}</span>,
      },
      {
        accessorKey: 'status',
        header: t('content.legalDocuments.columns.status', 'Status'),
        cell: ({ row }) => (
          <StatusBadge variant={STATUS_MAP[row.original.status]} dot>
            {row.original.status === 'published'
              ? t('content.legalDocuments.status.published', 'Published')
              : t('content.legalDocuments.status.draft', 'Draft')}
          </StatusBadge>
        ),
      },
      {
        accessorKey: 'effectiveAt',
        header: t('content.legalDocuments.columns.effectiveAt', 'Effective date'),
        cell: ({ row }) => (row.original.effectiveAt ? new Date(row.original.effectiveAt).toLocaleDateString() : '—'),
      },
      {
        accessorKey: 'updatedAt',
        header: t('content.legalDocuments.columns.updatedAt', 'Updated'),
        cell: ({ row }) => new Date(row.original.updatedAt).toLocaleString(),
      },
    ],
    [scopeQuery, t],
  )

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {isInstanceScope ? (
            <Badge variant="outline">{t('content.legalDocuments.scope.instanceBadge', 'Instance defaults')}</Badge>
          ) : null}
          {canManagePublicAccess ? (
            <div className="flex items-center gap-1 rounded-md border border-border p-1">
              <Button type="button" size="sm" variant={scopeMode === 'tenant' ? 'default' : 'ghost'} onClick={() => { setScopeMode('tenant'); setPage(1) }}>
                {t('content.legalDocuments.scope.tenant', 'Current tenant')}
              </Button>
              <Button type="button" size="sm" variant={scopeMode === 'instance' ? 'default' : 'ghost'} onClick={() => { setScopeMode('instance'); setPage(1) }}>
                {t('content.legalDocuments.scope.instance', 'Instance defaults')}
              </Button>
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={t('content.legalDocuments.filters.kind', 'Document kind')}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
            value={kindFilter}
            onChange={(e) => { setKindFilter(e.target.value); setPage(1) }}
          >
            <option value="">{t('content.legalDocuments.filters.allKinds', 'All kinds')}</option>
            <option value="privacy">{t('content.legalDocuments.kinds.privacy', 'Privacy Policy')}</option>
            <option value="terms">{t('content.legalDocuments.kinds.terms', 'Terms of Service')}</option>
          </select>
          <select
            aria-label={t('content.legalDocuments.filters.status', 'Status')}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value); setPage(1) }}
          >
            <option value="">{t('content.legalDocuments.filters.allStatuses', 'All statuses')}</option>
            <option value="draft">{t('content.legalDocuments.status.draft', 'Draft')}</option>
            <option value="published">{t('content.legalDocuments.status.published', 'Published')}</option>
          </select>
        </div>
      </div>

      <DataTable
        title={t('content.legalDocuments.title', 'Legal documents')}
        columns={columns}
        data={rows}
        isLoading={loading}
        error={error}
        actions={
          <Button asChild size="sm">
            <Link href={`/backend/content/legal-documents/create${scopeQuery}`}>
              <Plus className="mr-1 size-4" aria-hidden="true" />
              {t('content.legalDocuments.actions.create', 'New document')}
            </Link>
          </Button>
        }
        emptyState={
          <EmptyState
            title={t('content.legalDocuments.empty.title', 'No legal documents yet')}
            actionLabel={t('content.legalDocuments.actions.create', 'New document')}
            onAction={() => router.push(`/backend/content/legal-documents/create${scopeQuery}`)}
          />
        }
        rowActions={(row) => (
          <RowActions
            items={
              row.status === 'draft'
                ? [
                    { id: 'edit', label: t('content.legalDocuments.actions.edit', 'Edit'), href: `/backend/content/legal-documents/${row.id}${scopeQuery}` },
                    { id: 'publish', label: t('content.legalDocuments.actions.publish', 'Publish'), onSelect: () => void handlePublish(row) },
                    { id: 'delete', label: t('content.legalDocuments.actions.delete', 'Delete draft'), destructive: true, onSelect: () => void handleDelete(row) },
                  ]
                : [
                    { id: 'view', label: t('content.legalDocuments.actions.view', 'View'), href: `/backend/content/legal-documents/${row.id}${scopeQuery}` },
                    { id: 'new-version', label: t('content.legalDocuments.actions.newVersion', 'New version from this'), onSelect: () => void handleNewVersion(row) },
                  ]
            }
          />
        )}
        pagination={{ page, pageSize: 50, total, totalPages, totalIsCapped, onPageChange: setPage }}
      />

      <PublicAccessSection canManage={canManagePublicAccess} />
      {ConfirmDialogElement}
    </div>
  )
}

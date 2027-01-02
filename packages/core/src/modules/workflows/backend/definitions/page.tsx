"use client"

import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { tourAnchorProps } from '@open-mercato/shared/lib/guided-tours/anchor'
import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/workflows/extension-points'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@open-mercato/ui/primitives/tooltip'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { ConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flashDefinitionActionError } from '../../components/flashDefinitionActionError'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { TemplateGalleryDialog, type WorkflowTemplateGalleryItem } from '../../components/TemplateGalleryDialog'
import { buildVisualEditorHref, WORKFLOW_STUDIO_CREATE_HREF } from '../../lib/visual-editor-navigation'
import {
  P95DurationCell,
  RunsCell,
  SuccessRateCell,
  TaskSlaCell,
  useDefinitionMetrics,
} from '../../components/DefinitionMetricsCells'
import type { WorkflowRollupWindowKey } from '../../lib/metrics/definition-metrics'
import { getWorkflowListPageBounds } from '../../data/pagination'

type WorkflowDefinitionSource = 'code' | 'code_override' | 'user'

type WorkflowDefinition = {
  id: string
  workflowId: string
  workflowName: string
  description: string | null
  version: number
  definition: Record<string, unknown>
  enabled: boolean
  effectiveFrom: string | null
  effectiveTo: string | null
  metadata: {
    tags?: string[]
    category?: string
    icon?: string
  } | null
  tenantId: string
  organizationId: string
  createdAt: string
  updatedAt: string
  createdBy: string | null
  source?: WorkflowDefinitionSource
  isCodeBased?: boolean
}

type DefinitionsResponse = {
  data: WorkflowDefinition[]
  pagination: {
    total: number
    limit: number
    offset: number
    hasMore: boolean
    totalIsCapped?: boolean
  }
}

type CreateDefinitionResponse = {
  data?: {
    id?: string
  }
  error?: string
}

const WORKFLOW_ID_MAX_LENGTH = 100

function buildDuplicateWorkflowId(sourceWorkflowId: string, attempt: number): string {
  const suffix = attempt === 0 ? '_copy' : `_copy_${attempt + 1}`
  const maxBaseLength = Math.max(1, WORKFLOW_ID_MAX_LENGTH - suffix.length)
  const base = sourceWorkflowId.slice(0, maxBaseLength)
  return `${base}${suffix}`
}

export default function WorkflowDefinitionsListPage() {
  const scopeVersion = useOrganizationScopeVersion()
  return <ScopedWorkflowDefinitionsListPage key={scopeVersion} scopeVersion={scopeVersion} />
}

function ScopedWorkflowDefinitionsListPage({ scopeVersion }: { scopeVersion: number }) {
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(20)
  const [total, setTotal] = React.useState(0)
  const { lastAccessiblePage, reachableTotal, totalPages } = getWorkflowListPageBounds(total, pageSize)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const queryClient = useQueryClient()
  const { payload } = useBackendChrome()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [deleteTarget, setDeleteTarget] = React.useState<{ id: string; name: string; updatedAt: string | null } | null>(null)
  const [showTemplateGallery, setShowTemplateGallery] = React.useState(false)

  const handleTemplateSelect = React.useCallback((template: WorkflowTemplateGalleryItem | null) => {
    router.push(template
      ? `${WORKFLOW_STUDIO_CREATE_HREF}?template=${encodeURIComponent(template.id)}`
      : WORKFLOW_STUDIO_CREATE_HREF)
  }, [router])

  const { data, isLoading, error } = useQuery({
    queryKey: ['workflow-definitions', 'list', filterValues, page, scopeVersion],
    queryFn: async () => {
      const params = new URLSearchParams()
      const offset = (page - 1) * pageSize
      params.set('limit', pageSize.toString())
      params.set('offset', offset.toString())

      if (filterValues.enabled !== undefined && filterValues.enabled !== '') {
        params.set('enabled', filterValues.enabled as string)
      }
      if (filterValues.workflowId) params.set('workflowId', filterValues.workflowId as string)
      if (filterValues.search) params.set('search', filterValues.search as string)

      const result = await apiCall<DefinitionsResponse>(
        `/api/workflows/definitions?${params.toString()}`
      )

      if (!result.ok) {
        throw new Error('Failed to fetch workflow definitions')
      }

      const response = result.result
      if (response?.pagination) {
        setTotal(response.pagination.total || 0)
        setTotalIsCapped(response.pagination?.totalIsCapped === true)
      }

      return response?.data || []
    },
  })

  // Spec §8.5 operations KPIs. One batched request for the ids on this page, so
  // paging costs one extra call rather than one per row, and a failure degrades
  // the four columns to dashes instead of taking the list down. Columns are
  // hidden — not dashed — without the feature: a permanently empty column reads
  // as "this process has no runs", which is a different and wrong claim.
  const canViewMetrics = hasFeature(payload?.grantedFeatures, 'workflows.metrics.view')
  const visibleWorkflowIds = React.useMemo(
    () => (canViewMetrics ? (data ?? []).map((definition) => definition.workflowId) : []),
    [data, canViewMetrics],
  )
  const metricsWindow: WorkflowRollupWindowKey = '7d'
  const { byWorkflowId: metricsByWorkflowId, isLoading: metricsLoading } = useDefinitionMetrics(
    visibleWorkflowIds,
    metricsWindow,
  )

  const handleDelete = (id: string, workflowName: string, updatedAt: string | null) => {
    setDeleteTarget({ id, name: workflowName, updatedAt })
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return

    try {
      const result = await withScopedApiRequestHeaders(
        buildOptimisticLockHeader(deleteTarget.updatedAt),
        () => apiCall(`/api/workflows/definitions/${deleteTarget.id}`, {
          method: 'DELETE',
        }),
      )

      if (result.ok) {
        flash(t('workflows.messages.deleted'), 'success')
        queryClient.invalidateQueries({ queryKey: ['workflow-definitions'] })
      } else {
        const conflictError = Object.assign(new Error(t('workflows.messages.deleteFailed')), {
          status: result.status,
          ...(result.result && typeof result.result === 'object' ? result.result : {}),
        })
        if (!surfaceRecordConflict(conflictError, t)) {
          flash(t('workflows.messages.deleteFailed'), 'error')
        }
      }
    } catch (error) {
      flashDefinitionActionError(error, t('workflows.messages.deleteFailed'))
    } finally {
      setDeleteTarget(null)
    }
  }

  const handleToggleEnabled = async (id: string, currentEnabled: boolean, updatedAt: string | null) => {
    try {
      const result = await withScopedApiRequestHeaders(
        buildOptimisticLockHeader(updatedAt),
        () => apiCall(`/api/workflows/definitions/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: !currentEnabled,
          }),
        }),
      )

      if (result.ok) {
        flash(t('workflows.messages.updated'), 'success')
        queryClient.invalidateQueries({ queryKey: ['workflow-definitions'] })
      } else {
        const conflictError = Object.assign(new Error(t('workflows.messages.updateFailed')), {
          status: result.status,
          ...(result.result && typeof result.result === 'object' ? result.result : {}),
        })
        if (!surfaceRecordConflict(conflictError, t)) {
          flash(t('workflows.messages.updateFailed'), 'error')
        }
      }
    } catch (error) {
      flashDefinitionActionError(error, t('workflows.messages.updateFailed'))
    }
  }

  const handleDuplicate = async (definition: WorkflowDefinition) => {
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const duplicateWorkflowId = buildDuplicateWorkflowId(definition.workflowId, attempt)
        const result = await apiCall<CreateDefinitionResponse>('/api/workflows/definitions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workflowId: duplicateWorkflowId,
            workflowName: definition.workflowName,
            description: definition.description,
            version: definition.version,
            definition: definition.definition,
            metadata: definition.metadata,
            enabled: definition.enabled,
          }),
        })

        if (result.ok) {
          flash(t('workflows.messages.workflowDuplicated'), 'success')
          queryClient.invalidateQueries({ queryKey: ['workflow-definitions'] })
          return
        }

        if (result.status !== 409) {
          break
        }
      }
    } catch (error) {
      flashDefinitionActionError(error, t('workflows.errors.createFailed'))
      return
    }

    flash(t('workflows.errors.createFailed'), 'error')
  }

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    const next: FilterValues = {}
    Object.entries(values).forEach(([key, value]) => {
      if (value !== undefined && value !== '') next[key] = value
    })
    setFilterValues(next)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const filters: FilterDef[] = [
    {
      id: 'search',
      type: 'text',
      label: t('workflows.filters.search'),
      placeholder: t('workflows.filters.searchPlaceholder'),
    },
    {
      id: 'enabled',
      type: 'select',
      label: t('workflows.filters.status'),
      options: [
        { label: t('common.all'), value: '' },
        { label: t('common.enabled'), value: 'true' },
        { label: t('common.disabled'), value: 'false' },
      ],
    },
    {
      id: 'workflowId',
      type: 'text',
      label: t('workflows.filters.workflowId'),
      placeholder: t('workflows.filters.workflowIdPlaceholder'),
    },
  ]

  const columns: ColumnDef<WorkflowDefinition>[] = [
    {
      id: 'workflowName',
      header: t('workflows.fields.workflowName'),
      accessorKey: 'workflowName',
      meta: { truncate: false },
      // The Workflow ID column and the inline description were dropped — the row
      // was three lines tall. Both now live in a hover tooltip on the name.
      cell: ({ row }) => {
        const nameBlock = (
          <div className="cursor-default">
            <div className="flex items-center gap-2">
              <span className="font-medium">{row.original.workflowName}</span>
              {row.original.source === 'code' && (
                <Badge variant="secondary">{t('workflows.source.code')}</Badge>
              )}
              {row.original.source === 'code_override' && (
                <Badge variant="outline">{t('workflows.source.code_override')}</Badge>
              )}
            </div>
            {row.original.metadata?.category && (
              <div className="text-xs text-muted-foreground mt-0.5">
                {row.original.metadata.category}
              </div>
            )}
          </div>
        )
        if (!row.original.workflowId && !row.original.description) return nameBlock
        return (
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>{nameBlock}</TooltipTrigger>
              <TooltipContent
                side="right"
                align="start"
                variant="light"
                size="lg"
                className="max-w-md space-y-1"
              >
                <div className="font-mono text-xs">{row.original.workflowId}</div>
                {row.original.description ? (
                  <p className="text-xs text-muted-foreground whitespace-pre-wrap">
                    {row.original.description}
                  </p>
                ) : null}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )
      },
    },
    {
      id: 'version',
      header: t('workflows.fields.version'),
      accessorKey: 'version',
      meta: { truncate: false },
      cell: ({ row }) => (
        <Badge variant="secondary" className="font-mono">
          v{row.original.version}
        </Badge>
      ),
    },
    {
      id: 'enabled',
      header: t('workflows.fields.enabled'),
      accessorKey: 'enabled',
      cell: ({ row }) => (
        <button
          type="button"
            disabled={row.original.source === 'code'}
            onClick={(event) => {
              event.stopPropagation()
              if (row.original.source !== 'code') void handleToggleEnabled(row.original.id, row.original.enabled, row.original.updatedAt)
            }}
          className={`inline-flex items-center px-2 py-1 rounded text-xs font-medium cursor-pointer disabled:cursor-default ${
            row.original.enabled
              ? 'bg-status-success-bg text-status-success-text hover:bg-status-success-border'
              : 'bg-status-neutral-bg text-status-neutral-text hover:bg-status-neutral-border'
          }`}
          title={t('workflows.actions.toggleEnabled')}
        >
          {row.original.enabled ? t('common.yes') : t('common.no')}
        </button>
      ),
    },
    {
      id: 'tags',
      header: t('workflows.fields.tags'),
      cell: ({ row }) => {
        const tags = row.original.metadata?.tags || []
        if (tags.length === 0) return <span className="text-muted-foreground">-</span>
        return (
          <div className="flex flex-wrap gap-1">
            {tags.slice(0, 2).map((tag, idx) => (
              <Badge key={idx} variant="secondary">
                {tag}
              </Badge>
            ))}
            {tags.length > 2 && (
              <Badge variant="outline">+{tags.length - 2}</Badge>
            )}
          </div>
        )
      },
    },
    ...(canViewMetrics
      ? ([
          {
            id: 'metricsRuns',
            header: t('workflows.metrics.columns.runs'),
            meta: { truncate: false },
            cell: ({ row }) => (
              <RunsCell item={metricsByWorkflowId.get(row.original.workflowId)} loading={metricsLoading} />
            ),
          },
          {
            id: 'metricsSuccessRate',
            header: t('workflows.metrics.columns.successRate'),
            meta: { truncate: false },
            cell: ({ row }) => (
              <SuccessRateCell
                item={metricsByWorkflowId.get(row.original.workflowId)}
                loading={metricsLoading}
              />
            ),
          },
          {
            id: 'metricsP95Duration',
            header: t('workflows.metrics.columns.p95Duration'),
            meta: { truncate: false },
            cell: ({ row }) => (
              <P95DurationCell
                item={metricsByWorkflowId.get(row.original.workflowId)}
                loading={metricsLoading}
              />
            ),
          },
          {
            id: 'metricsTaskSla',
            header: t('workflows.metrics.columns.taskSla'),
            meta: { truncate: false },
            cell: ({ row }) => (
              <TaskSlaCell
                item={metricsByWorkflowId.get(row.original.workflowId)}
                loading={metricsLoading}
              />
            ),
          },
        ] as ColumnDef<WorkflowDefinition>[])
      : []),
    {
      id: 'createdAt',
      header: t('workflows.fields.createdAt'),
      accessorKey: 'createdAt',
      cell: ({ row }) => {
        return <span className="text-sm text-muted-foreground">{formatDisplayDate(row.original.createdAt, locale)}</span>
      },
    },
    {
      id: 'actions',
      header: '',
      cell: ({ row }) => {
        const isCodeOnly = row.original.source === 'code'
        const items = [
          // The form editor is retired (spec §10), so Edit and "Edit visually"
          // are the same destination now — one entry, pointing at the Studio.
          {
            id: 'edit',
            label: isCodeOnly ? t('common.view') : t('common.edit'),
            href: buildVisualEditorHref(row.original.id),
          },
          ...(!isCodeOnly ? [{
            id: row.original.enabled ? 'disable' : 'enable',
            label: row.original.enabled ? t('common.disable') : t('common.enable'),
            onSelect: () => handleToggleEnabled(row.original.id, row.original.enabled, row.original.updatedAt),
          }] : []),
          ...(!isCodeOnly ? [{
            id: 'duplicate',
            label: t('common.duplicate'),
            onSelect: () => handleDuplicate(row.original),
          }] : []),
          ...(!isCodeOnly ? [{
            id: 'delete',
            label: t('common.delete'),
            onSelect: () => handleDelete(row.original.id, row.original.workflowName, row.original.updatedAt),
            destructive: true,
          }] : []),
        ]
        return <RowActions items={items} />
      },
    },
  ]

  if (error) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={t('workflows.messages.loadFailed')}
            description={error.message}
            action={(
              <Button variant="outline" size="sm" onClick={() => queryClient.invalidateQueries({ queryKey: ['workflow-definitions'] })}>
                {t('common.retry', 'Retry')}
              </Button>
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <DataTable
        tourAnchor={{ anchor: 'workflows.definitions.row' }}
        title={t('workflows.list.title')}
        titleHeadingLevel={1}
          actions={(
            <div className="flex items-center gap-2">
              {/* One create entry since the form editor retired (spec §10): the
                  gallery offers a blank canvas alongside the templates, and both
                  land in the Studio. */}
              <Button onClick={() => setShowTemplateGallery(true)}>
                {t('workflows.actions.create')}
              </Button>
            </div>
          )}
          columns={columns}
          data={data || []}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          onRowClick={(row) => router.push(buildVisualEditorHref(row.id))}
          perspective={{
            tableId: extensionPoints.hosts.definitionsTable.tableId,
          }}
          emptyState={(
            <ListEmptyState
              entityName={t('workflows.list.title')}
              onCreate={() => setShowTemplateGallery(true)}
              createLabel={t('workflows.actions.create')}
            />
          )}
          pagination={{
            page,
            pageSize,
            total: reachableTotal,
            totalPages,
            totalIsCapped: totalIsCapped && page < lastAccessiblePage,
            onPageChange: (nextPage) => setPage(Math.min(nextPage, lastAccessiblePage)),
          }}
        />
        <TemplateGalleryDialog
          open={showTemplateGallery}
          onOpenChange={setShowTemplateGallery}
          onSelect={handleTemplateSelect}
        />
        {/* Deleting a definition is a yes/no interruption that must block, so it
            stays a confirmation in the shared ConfirmDialog rather than a rail.
            Mounted only with a target: the body names the record, and there is
            no record to name while the list is idle. */}
        {deleteTarget ? (
          <ConfirmDialog
            open
            onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}
            title={t('workflows.confirm.deleteTitle')}
            text={t('workflows.confirm.delete', { name: deleteTarget.name })}
            confirmText={t('common.delete')}
            cancelText={t('common.cancel')}
            variant="destructive"
            onConfirm={confirmDelete}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}

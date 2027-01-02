"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { useRouter } from 'next/navigation'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { BooleanIcon } from '@open-mercato/ui/backend/ValueIcons'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useScheduleMutation } from '../../../lib/useScheduleMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { TriggerStatusPanel } from '../../../components/TriggerStatusPanel'

type ScheduleRow = {
  id: string
  updatedAt: string | null
  name: string
  description?: string | null
  scopeType: 'system' | 'organization' | 'tenant'
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone: string
  targetType: 'queue' | 'command'
  targetQueue?: string | null
  targetCommand?: string | null
  isEnabled: boolean
  sourceType: 'user' | 'module'
  sourceModule?: string | null
  nextRunAt?: string | null
  lastRunAt?: string | null
}

type SchedulesResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  page?: number
  totalPages?: number
  totalIsCapped?: boolean
}

function mapApiItem(item: Record<string, unknown>): ScheduleRow | null {
  const id = typeof item.id === 'string' ? item.id : null
  if (!id) return null

  return {
    id,
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
    name: typeof item.name === 'string' ? item.name : '',
    description: typeof item.description === 'string' ? item.description : null,
    scopeType: (item.scopeType === 'system' || item.scopeType === 'organization' || item.scopeType === 'tenant')
      ? item.scopeType
      : 'tenant',
    scheduleType: (item.scheduleType === 'cron' || item.scheduleType === 'interval')
      ? item.scheduleType
      : 'cron',
    scheduleValue: typeof item.scheduleValue === 'string' ? item.scheduleValue : '',
    timezone: typeof item.timezone === 'string' ? item.timezone : 'UTC',
    targetType: (item.targetType === 'queue' || item.targetType === 'command')
      ? item.targetType
      : 'queue',
    targetQueue: typeof item.targetQueue === 'string' ? item.targetQueue : null,
    targetCommand: typeof item.targetCommand === 'string' ? item.targetCommand : null,
    isEnabled: item.isEnabled === true,
    sourceType: (item.sourceType === 'user' || item.sourceType === 'module')
      ? item.sourceType
      : 'user',
    sourceModule: typeof item.sourceModule === 'string' ? item.sourceModule : null,
    nextRunAt: typeof item.nextRunAt === 'string' ? item.nextRunAt : null,
    lastRunAt: typeof item.lastRunAt === 'string' ? item.lastRunAt : null,
  }
}


export default function SchedulerPage() {
  const t = useT()
  const mutateSchedule = useScheduleMutation()
  const locale = useLocale()
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'scheduler.jobs.manage')
  const canTrigger = hasFeature(payload?.grantedFeatures, 'scheduler.jobs.trigger')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const router = useRouter()
  const [rows, setRows] = React.useState<ScheduleRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(20)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [isLoading, setIsLoading] = React.useState(false)
  const scopeVersion = useOrganizationScopeVersion()

  const fetchSchedules = React.useCallback(async () => {
    setIsLoading(true)
    try {
      const params = new URLSearchParams({
        page: page.toString(),
        pageSize: pageSize.toString(),
      })
      if (search) params.set('search', search)

      const { result } = await apiCallOrThrow<SchedulesResponse>(
        `/api/scheduler/jobs?${params.toString()}`
      )

      const items = result?.items ?? []
      const mapped = items.map(mapApiItem).filter((x): x is ScheduleRow => x !== null)
      setRows(mapped)
      setTotal(result?.total ?? 0)
      setTotalPages(result?.totalPages ?? 1)
      setTotalIsCapped(result?.totalIsCapped === true)
    } catch (error) {
      flash(t('scheduler.error.fetch_failed', 'Failed to load schedules'), 'error')
      setRows([])
      setTotal(0)
      setTotalPages(1)
    } finally {
      setIsLoading(false)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, search, scopeVersion, t])

  React.useEffect(() => {
    fetchSchedules()
  }, [fetchSchedules])

  const handleDelete = React.useCallback(
    async (row: ScheduleRow) => {
      const confirmed = await confirm({
        title: t('scheduler.confirm.delete', 'Are you sure you want to delete this schedule?'),
        variant: 'destructive',
      })
      if (!confirmed) {
        return
      }

      try {
        await mutateSchedule({
          method: 'DELETE', id: row.id, updatedAt: row.updatedAt,
          onSuccess: async () => {
            flash(t('scheduler.success.deleted', 'Schedule deleted successfully'), 'success')
            await fetchSchedules()
          },
        })
      } catch (error) {
        if (surfaceRecordConflict(error, t, { onRefresh: fetchSchedules })) return
        const status = (error as { status?: unknown } | null)?.status
        if (status === 404) {
          flash(t('scheduler.error.not_found', 'Schedule not found'), 'error')
          fetchSchedules()
          return
        }
        flash(t('scheduler.error.delete_failed', 'Failed to delete schedule'), 'error')
      }
    },
    [confirm, t, fetchSchedules, mutateSchedule]
  )

  const handleTrigger = React.useCallback(
    async (row: ScheduleRow) => {
      try {
        await mutateSchedule({
          method: 'POST', id: row.id,
          onSuccess: () => { flash(t('scheduler.success.triggered', 'Schedule triggered successfully'), 'success') },
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : t('scheduler.error.trigger_failed', 'Failed to trigger schedule')
        flash(message, 'error')
      }
    },
    [t, mutateSchedule]
  )

  const columns = React.useMemo<ColumnDef<ScheduleRow>[]>(
    () => [
      {
        id: 'name',
        accessorKey: 'name',
        header: t('scheduler.field.name', 'Name'),
        cell: ({ row }) => (
          <span className="font-medium">{row.original.name}</span>
        ),
      },
      {
        id: 'scheduleType',
        accessorKey: 'scheduleType',
        header: t('scheduler.field.schedule_type', 'Type'),
        cell: ({ row }) => (
          <span>{t(`scheduler.type.${row.original.scheduleType}`, row.original.scheduleType)}</span>
        ),
      },
      {
        id: 'scheduleValue',
        accessorKey: 'scheduleValue',
        header: t('scheduler.field.schedule', 'Schedule'),
        cell: ({ row }) => (
          <span className="text-sm">
            {row.original.scheduleValue}
          </span>
        ),
      },
      {
        id: 'targetType',
        accessorKey: 'targetType',
        header: t('scheduler.field.target', 'Target'),
        cell: ({ row }) => {
          const target = row.original.targetType === 'queue'
            ? row.original.targetQueue
            : row.original.targetCommand
          return (
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">
                {t(`scheduler.target.${row.original.targetType}`, row.original.targetType)}
              </span>
              <span className="text-sm">{target || '-'}</span>
            </div>
          )
        },
      },
      {
        id: 'nextRunAt',
        accessorKey: 'nextRunAt',
        header: t('scheduler.field.next_run', 'Next Run'),
        cell: ({ row }) => (
          <span className="text-sm">
            {formatDisplayDateTime(row.original.nextRunAt, locale) || '-'}
          </span>
        ),
      },
      {
        id: 'isEnabled',
        accessorKey: 'isEnabled',
        header: t('scheduler.field.active', 'Active'),
        cell: ({ row }) => <BooleanIcon value={row.original.isEnabled} />,
      },
      {
        id: 'sourceType',
        accessorKey: 'sourceType',
        header: t('scheduler.field.source', 'Source'),
        cell: ({ row }) => (
          <span className="text-xs capitalize">
            {row.original.sourceType === 'module'
              ? t('scheduler.details.source_module', 'Module')
              : t('scheduler.details.source_user', 'User-created')}
            {row.original.sourceModule && ` (${row.original.sourceModule})`}
          </span>
        ),
      },
    ],
    [t, locale]
  )

  const rowActions = React.useCallback((row: ScheduleRow): RowActionItem[] => {
    const actions: RowActionItem[] = [{
      id: 'view',
      label: t('scheduler.action.view', 'View Details'),
      onSelect: () => router.push(`/backend/config/scheduled-jobs/${encodeURIComponent(row.id)}`),
    }]
    if (canManage) {
      actions.push({
        id: 'edit',
        label: t('scheduler.action.edit', 'Edit'),
        onSelect: () => router.push(`/backend/config/scheduled-jobs/${encodeURIComponent(row.id)}/edit`),
      })
    }
    if (canTrigger) {
      actions.push({
        id: 'trigger',
        label: t('scheduler.action.trigger', 'Run Now'),
        onSelect: () => handleTrigger(row),
      })
    }
    if (canManage) {
      actions.push({
        id: 'delete',
        label: t('scheduler.action.delete', 'Delete'),
        onSelect: () => handleDelete(row),
        destructive: true,
      })
    }
    return actions
  }, [t, router, canManage, canTrigger, handleDelete, handleTrigger])

  return (
    <Page>
      <PageBody>
        {payload?.canAccessInstallationAdmin === true ? <TriggerStatusPanel /> : null}
        <DataTable<ScheduleRow>
        title={t('scheduler.title', 'Scheduled Jobs')}
        titleHeadingLevel={1}
          actions={canManage ? (
            <Button type="button" onClick={() => router.push('/backend/config/scheduled-jobs/new')}>
              {t('scheduler.action.create', 'New Schedule')}
            </Button>
          ) : undefined}
          columns={columns}
          data={rows}
          onRowClick={(row) => router.push(`/backend/config/scheduled-jobs/${encodeURIComponent(row.id)}`)}
          rowActions={(row) => <RowActions items={rowActions(row)} />}
          emptyState={(
            <ListEmptyState
              entityName={t('scheduler.title', 'Scheduled Jobs')}
              createHref={canManage ? '/backend/config/scheduled-jobs/new' : undefined}
              createLabel={t('scheduler.action.create', 'New Schedule')}
            />
          )}
          pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={isLoading}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          searchPlaceholder={t('scheduler.search.placeholder', 'Search schedules...')}
          refreshButton={{
            label: t('scheduler.action.refresh', 'Refresh'),
            onRefresh: fetchSchedules,
          }}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}

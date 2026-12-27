'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Lock } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { DataExitLoadError } from '../../../components/LoadError'
import { describeDataExitStatus } from '../../../components/DataExitStatusBadge'
import { formatBytes, formatDateTime, formatNumber, isCancellable, runProgressPercent } from '../../../components/format'
import type { DataExitOptions, DataExitRunList, DataExitRunRow } from '../../../components/types'
import { useRunActions } from '../../../components/useRunActions'

const PAGE_SIZE = 20
const EMPTY_LIST: DataExitRunList = { items: [], total: 0, page: 1, pageSize: PAGE_SIZE, totalPages: 0, schedulerAvailable: true }

type Kpis = { running: number | null; scheduled: number | null; completed: number | null }

async function countRuns(query: string): Promise<number | null> {
  const call = await apiCall<DataExitRunList>(`/api/data_exit/runs?pageSize=1&${query}`, undefined, { fallback: null })
  return call.ok && call.result ? call.result.total : null
}

export default function DataExitRunsPage() {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const router = useRouter()
  const [page, setPage] = React.useState(1)
  const [data, setData] = React.useState<DataExitRunList>(EMPTY_LIST)
  const [options, setOptions] = React.useState<DataExitOptions | null>(null)
  const [kpis, setKpis] = React.useState<Kpis>({ running: null, scheduled: null, completed: null })
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState(false)
  const requestId = React.useRef(0)

  const load = React.useCallback(async () => {
    const id = ++requestId.current
    setIsLoading(true)
    setLoadError(false)
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString()
    try {
      const [list, running, scheduled, completed] = await Promise.all([
        apiCall<DataExitRunList>(`/api/data_exit/runs?page=${page}&pageSize=${PAGE_SIZE}`, undefined, { fallback: null }),
        countRuns('status=running'),
        countRuns('status=scheduled'),
        countRuns(`status=completed&createdAfter=${encodeURIComponent(since)}`),
      ])
      if (id !== requestId.current) return
      if (list.ok && list.result) setData(list.result)
      else setLoadError(true)
      setKpis({ running, scheduled, completed })
    } catch {
      if (id === requestId.current) setLoadError(true)
    } finally {
      if (id === requestId.current) setIsLoading(false)
    }
  }, [page])

  React.useEffect(() => {
    void load()
  }, [load])

  React.useEffect(() => {
    void apiCall<DataExitOptions>('/api/data_exit/options', undefined, { fallback: null }).then((call) => {
      if (call.ok && call.result) setOptions(call.result)
    })
  }, [])

  useAppEvent('data_exit.run.*', () => void load(), [load])

  const { cancelRun, resumeRun, ConfirmDialogElement } = useRunActions('data-exit-runs', load)
  const canStart = Boolean(options && (options.capabilities.exportOrganization || options.capabilities.exportTenant))
  const canSubjectExport = Boolean(options?.capabilities.subjectExport)
  const organizationNames = React.useMemo(
    () => new Map((options?.organizations ?? []).map((organization) => [organization.id, organization.name])),
    [options],
  )

  const columns = React.useMemo<ColumnDef<DataExitRunRow>[]>(
    () => [
      {
        accessorKey: 'organizationId',
        header: t('data_exit.list.columns.scope', 'Scope'),
        cell: ({ row }) => {
          const scopeLabel = row.original.organizationId
            ? organizationNames.get(row.original.organizationId) ?? row.original.organizationId
            : t('data_exit.scope.tenant', 'Whole tenant')
          if (row.original.kind === 'subject') {
            const count = row.original.subjectSummary?.count ?? 0
            return (
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">
                  {t('data_exit.list.subjectBadge', 'GDPR subject ({count})', { count: formatNumber(count) })}
                </span>
                <span className="text-xs text-muted-foreground">{scopeLabel}</span>
              </div>
            )
          }
          if (row.original.profile === 'gdpr_return') {
            return (
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">
                  {t('data_exit.profile.gdpr_return', 'GDPR tenant return')}
                </span>
                <span className="text-xs text-muted-foreground">{scopeLabel}</span>
              </div>
            )
          }
          return scopeLabel
        },
      },
      {
        accessorKey: 'mode',
        header: t('data_exit.list.columns.mode', 'Encrypted data'),
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <span>
              {row.original.mode === 'plain'
                ? t('data_exit.mode.plain', 'Decrypted (plain)')
                : t('data_exit.mode.encrypted', 'Kept encrypted')}
            </span>
            {row.original.archiveEncrypted ? (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Lock className="size-3" aria-hidden="true" />
                {t('data_exit.archivePassword.badge', 'AES-256 password-protected')}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: 'includeFiles',
        header: t('data_exit.list.columns.files', 'Files'),
        cell: ({ row }) => (row.original.includeFiles ? t('data_exit.common.yes', 'Yes') : t('data_exit.common.no', 'No')),
      },
      {
        accessorKey: 'partSizeBytes',
        header: t('data_exit.list.columns.partSize', 'Max part size'),
        cell: ({ row }) => formatBytes(row.original.partSizeBytes),
      },
      {
        accessorKey: 'status',
        header: t('data_exit.list.columns.status', 'Status'),
        cell: ({ row }) => {
          const { variant, label } = describeDataExitStatus(row.original, t)
          return <StatusBadge variant={variant} dot>{label}</StatusBadge>
        },
      },
      {
        id: 'progress',
        header: t('data_exit.list.columns.progress', 'Progress'),
        cell: ({ row }) => {
          const percent = runProgressPercent(row.original)
          return (
            <div className="flex min-w-40 flex-col gap-1">
              {percent !== null ? <Progress value={percent} size="sm" /> : null}
              <span className="text-xs text-muted-foreground">
                {t('data_exit.list.progressSummary', '{records} records · {parts} parts', {
                  records: formatNumber(row.original.totals.records),
                  parts: formatNumber(row.original.totals.parts),
                })}
              </span>
            </div>
          )
        },
      },
      {
        accessorKey: 'createdAt',
        header: t('data_exit.list.columns.created', 'Created'),
        cell: ({ row }) => formatDateTime(row.original.scheduledFor ?? row.original.createdAt, locale, dateLocaleSettings),
      },
    ],
    [organizationNames, t, locale, dateLocaleSettings],
  )

  return (
    <Page>
      <PageBody>
        <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-4">
          <KpiCard title={t('data_exit.list.kpi.running', 'Running')} value={kpis.running} loading={isLoading && kpis.running === null} />
          <KpiCard title={t('data_exit.list.kpi.scheduled', 'Scheduled')} value={kpis.scheduled} loading={isLoading && kpis.scheduled === null} />
          <KpiCard
            title={t('data_exit.list.kpi.completed', 'Completed (30 days)')}
            value={kpis.completed}
            loading={isLoading && kpis.completed === null}
          />
          <KpiCard
            title={t('data_exit.list.kpi.retention', 'Archive retention')}
            value={options?.retention.days ?? null}
            suffix={` ${t('data_exit.list.kpi.days', 'days')}`}
            loading={!options}
          />
        </div>
        {!data.schedulerAvailable ? (
          <Alert status="warning" className="mb-4">
            <AlertDescription>
              {t(
                'data_exit.list.schedulerUnavailable',
                'The scheduler module is unavailable. Scheduled data exits start the next time this page is opened after their time.',
              )}
            </AlertDescription>
          </Alert>
        ) : null}
        <DataTable<DataExitRunRow>
          title={t('data_exit.title', 'Data exit')}
          titleHeadingLevel={1}
          actions={
            canStart || canSubjectExport ? (
              <div className="flex items-center gap-2">
                {canSubjectExport ? (
                  <Button asChild size="sm" variant="outline">
                    <Link href="/backend/config/data-exit/subject">
                      {t('data_exit.subject.nav', 'GDPR subject export')}
                    </Link>
                  </Button>
                ) : null}
                {canStart ? (
                  <Button asChild size="sm">
                    <Link href="/backend/config/data-exit/new">{t('data_exit.list.new', 'New data exit')}</Link>
                  </Button>
                ) : null}
              </div>
            ) : undefined
          }
          columns={columns}
          data={data.items}
          error={loadError ? (
            <DataExitLoadError
              label={t('data_exit.list.loadError', 'Could not load data exits.')}
              onRetry={() => void load()}
            />
          ) : null}
          emptyState={
            <div className="py-10 text-center text-sm text-muted-foreground">
              {t('data_exit.list.empty', 'No data exits yet. Start one to export all data of a tenant or organization.')}
            </div>
          }
          onRowClick={(row) => router.push(`/backend/config/data-exit/${row.id}`)}
          rowActions={(row) => (
            <RowActions
              items={[
                { id: 'open', label: t('data_exit.actions.open', 'Open'), onSelect: () => router.push(`/backend/config/data-exit/${row.id}`) },
                ...(options?.capabilities.download && row.totals.parts > 0 && row.status !== 'expired'
                  ? [{ id: 'download', label: t('data_exit.actions.download', 'Download parts'), onSelect: () => router.push(`/backend/config/data-exit/${row.id}#parts`) }]
                  : []),
                ...(row.resumable ? [{ id: 'resume', label: t('data_exit.actions.resume', 'Resume'), onSelect: () => void resumeRun(row.id) }] : []),
                ...(isCancellable(row)
                  ? [{ id: 'cancel', label: t('data_exit.actions.cancel', 'Cancel data exit'), destructive: true, onSelect: () => void cancelRun(row.id) }]
                  : []),
              ]}
            />
          )}
          pagination={{ page, pageSize: PAGE_SIZE, total: data.total, totalPages: Math.max(1, data.totalPages), onPageChange: setPage }}
          isLoading={isLoading}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}

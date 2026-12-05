'use client'

import { useId, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Check, Copy, X } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { ModulesResponse } from '../api/openapi'
import { extensionPoints } from '../extension-points'

type ModuleEntry = ModulesResponse['modules'][number]
type TableRow = ModuleEntry & { details?: true }

const PAGE_SIZE = 50
const DOCTOR_COMMAND = 'yarn mercato module doctor'
const EMPTY_VALUE = '—'

function getModuleDetails(row: TableRow): TableRow[] | undefined {
  if (row.details || !row.inactiveOptional.length) return undefined
  return [{ ...row, id: `${row.id}:details`, details: true }]
}

function ModuleDoctorCommand() {
  const t = useT()
  const copyLabel = t('configs.modules.copyCommand')

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(DOCTOR_COMMAND)
      flash(t('configs.modules.commandCopied'), 'success')
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'configs', code: 'configs.module_doctor_copy_failed' })
      flash(t('configs.modules.copyFailed'), 'error')
    }
  }

  return (
    <div className="space-y-1 whitespace-normal">
      <p className="text-sm text-muted-foreground">{t('configs.modules.commandHint')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="text-sm">{DOCTOR_COMMAND}</code>
        <IconButton type="button" variant="ghost" size="sm" aria-label={copyLabel} onClick={copyCommand}>
          <Copy aria-hidden="true" />
        </IconButton>
      </div>
    </div>
  )
}

export function ModulesTable() {
  const t = useT()
  const filterId = useId()
  const [onlyInactive, setOnlyInactive] = useState(false)
  const [page, setPage] = useState(1)
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: ['configs', 'modules'],
    queryFn: ({ signal }) => readApiResultOrThrow<ModulesResponse>('/api/configs/modules', { signal }),
  })

  const columns = useMemo<ColumnDef<TableRow>[]>(() => [
    {
      id: 'module',
      header: t('configs.modules.columns.module'),
      meta: { truncate: false },
      cell: ({ row: { original } }) => original.details ? null : (
        <span className="block whitespace-normal">
          <span className="block font-medium">{original.title ?? original.id}</span>
          {original.title && original.title !== original.id ? (
            <code className="text-sm text-muted-foreground">{original.id}</code>
          ) : null}
        </span>
      ),
    },
    {
      id: 'requires',
      header: t('configs.modules.columns.requires'),
      meta: { truncate: false },
      cell: ({ row: { original } }) => original.details ? null : (
        <span className="whitespace-normal wrap-anywhere">{original.requires.join(', ') || EMPTY_VALUE}</span>
      ),
    },
    {
      id: 'optionalRequires',
      header: t('configs.modules.columns.optionalRequires'),
      meta: { truncate: false },
      cell: ({ row: { original } }) => {
        if (original.details) return (
          <ul className="space-y-2 text-sm whitespace-normal">
            {original.inactiveOptional.map(({ moduleId, capabilityKey }) => (
              <li key={moduleId}>
                <code className="font-medium">{moduleId}</code>
                <p className="text-muted-foreground">
                  {t(capabilityKey, t('configs.modules.inactiveFallback', { moduleId }))}
                </p>
              </li>
            ))}
          </ul>
        )

        if (!original.optionalRequires.length) return EMPTY_VALUE
        const inactive = new Set(original.inactiveOptional.map(({ moduleId }) => moduleId))
        return (
          <div className="flex flex-wrap gap-1.5">
            {original.optionalRequires.map((moduleId) => inactive.has(moduleId) ? (
              <StatusBadge key={moduleId} variant="neutral" appearance="stroke">
                <span className="inline-flex" title={t('configs.modules.inactive')}>
                  <X role="img" aria-label={t('configs.modules.inactive')} className="size-3 text-status-error-icon" />
                </span>
                {moduleId}
              </StatusBadge>
            ) : (
              <StatusBadge key={moduleId} variant="neutral">
                <span className="inline-flex" title={t('configs.modules.active')}>
                  <Check role="img" aria-label={t('configs.modules.active')} className="size-3 text-status-success-icon" />
                </span>
                {moduleId}
              </StatusBadge>
            ))}
          </div>
        )
      },
    },
    {
      id: 'requiredBy',
      header: t('configs.modules.columns.requiredBy'),
      meta: { truncate: false },
      cell: ({ row: { original } }) => original.details ? <ModuleDoctorCommand /> : (
        <span className="whitespace-normal wrap-anywhere">{original.requiredBy.join(', ') || EMPTY_VALUE}</span>
      ),
    },
  ], [t])

  if (isPending) return <LoadingMessage label={t('configs.modules.loading')} />
  if (isError) return (
    <ErrorMessage
      label={t('configs.modules.loadError')}
      action={<Button type="button" variant="outline" onClick={() => void refetch()}>{t('configs.modules.retry')}</Button>}
    />
  )

  const visibleModules = onlyInactive ? data.modules.filter((entry) => entry.inactiveOptional.length > 0) : data.modules
  const total = visibleModules.length
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)

  return (
    <DataTable<TableRow>
      columns={columns}
      data={visibleModules.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)}
      extensionTableId={extensionPoints.hosts.modulesTable.tableId}
      getSubRows={getModuleDetails}
      sortable={false}
      exporter={false}
      showQueryTime={false}
      emptyState={t(onlyInactive ? 'configs.modules.emptyFiltered' : 'configs.modules.empty')}
      pagination={{ page: currentPage, pageSize: PAGE_SIZE, total, totalPages, onPageChange: setPage }}
      title={(
        <div className="flex items-center gap-2">
          <Checkbox
            id={filterId}
            checked={onlyInactive}
            onCheckedChange={(checked) => {
              setOnlyInactive(checked === true)
              setPage(1)
            }}
          />
          <label className="text-sm font-normal" htmlFor={filterId}>{t('configs.modules.filterInactive')}</label>
        </div>
      )}
    />
  )
}

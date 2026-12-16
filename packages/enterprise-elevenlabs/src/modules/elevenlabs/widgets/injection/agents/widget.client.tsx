'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { ConfigurationPanel } from '../../../components/ConfigurationPanel'
import { useCanManageBindings } from '../../../components/useCanManageBindings'
import type { BindingItem, BindingListResponse, StatusResponse } from '../../../components/types'

const PAGE_SIZE = 25

export default function AgentsTabWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  const router = useRouter()
  const { canManageBindings, canManageCredentials } = useCanManageBindings()
  const [status, setStatus] = React.useState<StatusResponse | null>(null)
  const [statusFailed, setStatusFailed] = React.useState(false)
  const [rows, setRows] = React.useState<BindingItem[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [page, setPage] = React.useState(1)
  const [search, setSearch] = React.useState('')
  const [loading, setLoading] = React.useState(true)

  const loadStatus = React.useCallback(async () => {
    const response = await apiCall<StatusResponse>('/api/elevenlabs/status')
    if (response.ok && response.result) {
      setStatus(response.result)
      setStatusFailed(false)
    } else {
      setStatusFailed(true)
    }
  }, [])

  const loadBindings = React.useCallback(async () => {
    setLoading(true)
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) })
      if (search.trim()) params.set('search', search.trim())
      const response = await apiCall<BindingListResponse>(`/api/elevenlabs/bindings?${params.toString()}`)
      if (response.ok && response.result) {
        setRows(response.result.items)
        setTotal(response.result.total)
        setTotalIsCapped(response.result.totalIsCapped === true)
      } else {
        setRows([])
        setTotal(0)
        setTotalIsCapped(false)
      }
    } finally {
      setLoading(false)
    }
  }, [page, search])

  React.useEffect(() => { void loadStatus() }, [loadStatus])
  React.useEffect(() => { void loadBindings() }, [loadBindings])

  const columns = React.useMemo<ColumnDef<BindingItem>[]>(() => [
    {
      accessorKey: 'name',
      header: t('elevenlabs.agents.columns.name', 'Name'),
      meta: { truncate: true, maxWidth: '16rem' },
    },
    {
      accessorKey: 'key',
      header: t('elevenlabs.agents.columns.key', 'Key'),
      cell: ({ row }) => <code className="text-xs">{row.original.key}</code>,
    },
    {
      accessorKey: 'remoteAgentName',
      header: t('elevenlabs.agents.columns.remoteAgent', 'ElevenLabs agent'),
      cell: ({ row }) => row.original.remoteAgentName ?? row.original.remoteAgentId,
      meta: { truncate: true, maxWidth: '16rem' },
    },
    {
      id: 'tools',
      header: t('elevenlabs.agents.columns.tools', 'Tools'),
      cell: ({ row }) => {
        const provisioned = Object.keys(row.original.provisionedTools).length
        return (
          <StatusBadge variant={provisioned > 0 ? 'success' : 'neutral'} dot>
            {provisioned > 0
              ? t('elevenlabs.provisioning.statusProvisioned', '{count} tools provisioned', { count: provisioned })
              : t('elevenlabs.provisioning.statusNone', 'Not provisioned')}
          </StatusBadge>
        )
      },
    },
  ], [t])

  const integrationReady = Boolean(status?.integrationEnabled && status.apiKeyConfigured)

  return (
    <div className="space-y-6" data-testid="elevenlabs-agents-tab">
      <section className="space-y-3 rounded-lg border p-4">
        <h3 className="text-base font-semibold">{t('elevenlabs.config.title', 'Connection')}</h3>
        {statusFailed ? (
          <ErrorMessage label={t('elevenlabs.config.loadFailed', 'Could not load the ElevenLabs status.')} />
        ) : status ? (
          <ConfigurationPanel status={status} canManage={canManageCredentials} onChanged={loadStatus} />
        ) : (
          <LoadingMessage label={t('elevenlabs.config.loading', 'Loading status…')} />
        )}
      </section>
      <DataTable<BindingItem>
        embedded
        title={t('elevenlabs.agents.title', 'Voice agents')}
        actions={canManageBindings && integrationReady ? (
          <Button asChild>
            <Link href="/backend/elevenlabs/bindings/new" data-testid="elevenlabs-connect-agent">
              <Plus className="size-4" />
              {t('elevenlabs.agents.connect', 'Connect agent')}
            </Link>
          </Button>
        ) : undefined}
        columns={columns}
        data={rows}
        isLoading={loading}
        searchValue={search}
        onSearchChange={(value) => { setSearch(value); setPage(1) }}
        pagination={{
          page,
          pageSize: PAGE_SIZE,
          total,
          totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
          totalIsCapped,
          onPageChange: setPage,
        }}
        emptyState={t('elevenlabs.agents.empty', 'No ElevenLabs agents are connected yet.')}
        onRowClick={(row) => router.push(`/backend/elevenlabs/bindings/${encodeURIComponent(row.id)}`)}
        rowActions={(row) => (
          <RowActions
            items={[
              {
                id: 'open',
                label: t('elevenlabs.agents.open', 'Open'),
                href: `/backend/elevenlabs/bindings/${encodeURIComponent(row.id)}`,
              },
            ]}
          />
        )}
      />
    </div>
  )
}

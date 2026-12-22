'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import {
  Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator,
} from '@open-mercato/ui/primitives/breadcrumb'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { CompanyOverview } from '../formConfig'

type CompanyRef = NonNullable<CompanyOverview['parentCompany']>
type HierarchyPage = {
  company: CompanyRef
  parent: CompanyRef | null
  ancestors: CompanyRef[]
  children: CompanyRef[]
  page: number
  total: number
}

const PAGE_SIZE = 20
const companyHref = (id: string) => `/backend/customers/companies-v2/${encodeURIComponent(id)}`

type CompanyHierarchySectionProps = {
  companyId: string
  refreshKey?: number
  onSetParent?: () => void
  isSaving?: boolean
}

export function CompanyHierarchySection({ companyId, refreshKey, onSetParent, isSaving }: CompanyHierarchySectionProps) {
  const t = useT()
  const [page, setPage] = React.useState(1)
  const [data, setData] = React.useState<HierarchyPage | null>(null)
  const [failed, setFailed] = React.useState(false)
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setLoading(true)
    const url = `/api/customers/companies/${encodeURIComponent(companyId)}/hierarchy?page=${page}&pageSize=${PAGE_SIZE}`
    void readApiResultOrThrow<HierarchyPage>(url, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return
      const lastPage = Math.max(1, Math.ceil(result.total / PAGE_SIZE))
      if (page > lastPage) setPage(lastPage)
      else {
        setData(result)
        setLoading(false)
      }
    }, (error: unknown) => {
      if (controller.signal.aborted) return
      reportTelemetryError(new Error('[internal] Company hierarchy load failed'), {
        module: 'customers',
        code: 'customers.company_hierarchy_load_failed',
        attributes: { failure: error instanceof Error ? error.name : typeof error },
      })
      setFailed(true)
      setLoading(false)
    })
    return () => controller.abort()
  }, [companyId, page, refreshKey])

  const columns = React.useMemo<DataTableProps<CompanyRef>['columns']>(() => [
    {
      accessorKey: 'displayName',
      header: t('customers.companies.hierarchy.columns.name'),
      meta: { truncate: true },
    },
    {
      accessorKey: 'isActive',
      header: t('customers.companies.hierarchy.columns.status'),
      cell: ({ row }) => (
        <StatusBadge variant={row.original.isActive ? 'success' : 'neutral'}>
          {row.original.isActive
            ? t('customers.dictionaries.defaults.status.active')
            : t('customers.dictionaries.defaults.status.inactive')}
        </StatusBadge>
      ),
    },
  ], [t])

  if (failed) return <ErrorMessage label={t('customers.companies.hierarchy.loadError')} />
  if (!data) return <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />
  if (!data.parent && !data.total) {
    return (
      <TabEmptyState
        title={t('customers.companies.hierarchy.empty')}
        description={onSetParent ? t('customers.companies.hierarchy.emptyHint') : t('customers.companies.hierarchy.readOnlyHint')}
        actionLabel={onSetParent ? t('customers.companies.hierarchy.actions.setParent') : undefined}
        onAction={onSetParent}
        disabled={isSaving}
      />
    )
  }

  return (
    <div className="space-y-4">
      <Breadcrumb aria-label={t('customers.companies.hierarchy.breadcrumbLabel')} divider="arrow">
        <BreadcrumbList className="flex-col items-start sm:flex-row sm:flex-wrap sm:items-center">
          {data.ancestors.map((ancestor) => (
            <React.Fragment key={ancestor.id}>
              <BreadcrumbItem>
                <BreadcrumbLink asChild><Link href={companyHref(ancestor.id)}>{ancestor.displayName}</Link></BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator className="hidden sm:inline-flex" />
            </React.Fragment>
          ))}
          <BreadcrumbItem><BreadcrumbPage>{data.company.displayName}</BreadcrumbPage></BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      {data.total > 0 && (
        <DataTable
          columns={columns}
          data={data.children}
          sortable={false}
          isLoading={loading}
          rowClickActionIds={['open']}
          rowActions={(child) => (
            <RowActions items={[{ id: 'open', label: t('customers.companies.hierarchy.actions.open'), href: companyHref(child.id) }]} />
          )}
          pagination={{
            page, pageSize: PAGE_SIZE, total: data.total,
            totalPages: Math.ceil(data.total / PAGE_SIZE), totalIsCapped: false, onPageChange: setPage,
          }}
        />
      )}
    </div>
  )
}

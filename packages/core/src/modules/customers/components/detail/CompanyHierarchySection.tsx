"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Building2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, type PaginationProps } from '@open-mercato/ui/backend/DataTable'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@open-mercato/ui/primitives/breadcrumb'

export const COMPANY_HIERARCHY_CHILDREN_PAGE_SIZE = 20

export type CompanyHierarchyRef = {
  id: string
  displayName: string
  isActive: boolean
  updatedAt: string
}

export type CompanyHierarchyPayload = {
  parent: CompanyHierarchyRef | null
  ancestors: CompanyHierarchyRef[]
  children: CompanyHierarchyRef[]
  page: number
  pageSize: number
  total: number
}

export type CompanyHierarchySectionProps = {
  companyId: string
  companyName: string
  refreshKey?: string | number | null
}

export function companyDetailHref(companyId: string): string {
  return `/backend/customers/companies-v2/${encodeURIComponent(companyId)}?tab=hierarchy`
}

export function CompanyHierarchySection({ companyId, companyName, refreshKey }: CompanyHierarchySectionProps) {
  const t = useT()
  const router = useRouter()
  const [page, setPage] = React.useState(1)
  const [data, setData] = React.useState<CompanyHierarchyPayload | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const loadErrorLabel = t('customers.companies.hierarchy.errors.loadFailed', 'Failed to load the company hierarchy.')
  const inactiveLabel = t('customers.companies.hierarchy.inactive', 'Inactive')

  React.useEffect(() => {
    setPage(1)
    setData(null)
  }, [companyId])

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    const params = new URLSearchParams({ page: String(page), pageSize: String(COMPANY_HIERARCHY_CHILDREN_PAGE_SIZE) })
    readApiResultOrThrow<CompanyHierarchyPayload>(
      `/api/customers/companies/${encodeURIComponent(companyId)}/hierarchy?${params.toString()}`,
      undefined,
      { errorMessage: loadErrorLabel },
    )
      .then((payload) => {
        if (!cancelled) setData(payload)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : loadErrorLabel)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, loadErrorLabel, page, refreshKey, reloadToken])

  const columns = React.useMemo<ColumnDef<CompanyHierarchyRef>[]>(() => [
    {
      accessorKey: 'displayName',
      header: t('customers.companies.hierarchy.children.columns.name', 'Company'),
      meta: { truncate: true, maxWidth: '28rem' },
      cell: (info) => {
        const row = info.row.original
        return (
          <Link
            href={companyDetailHref(row.id)}
            className="font-medium text-foreground hover:underline"
            onClick={(event) => event.stopPropagation()}
          >
            {row.displayName}
          </Link>
        )
      },
    },
    {
      accessorKey: 'isActive',
      header: t('customers.companies.hierarchy.children.columns.status', 'Status'),
      cell: (info) => (info.row.original.isActive ? null : <StatusBadge variant="neutral">{inactiveLabel}</StatusBadge>),
    },
  ], [inactiveLabel, t])

  if (loading && !data) {
    return <LoadingMessage label={t('customers.companies.hierarchy.loading', 'Loading hierarchy…')} />
  }
  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={(
          <Button type="button" variant="outline" onClick={() => setReloadToken((value) => value + 1)}>
            {t('customers.companies.hierarchy.retry', 'Retry')}
          </Button>
        )}
      />
    )
  }
  if (!data) return null

  const total = data.total
  const pagination: PaginationProps = {
    page: data.page,
    pageSize: data.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / data.pageSize)),
    onPageChange: setPage,
  }
  const hasAncestors = data.ancestors.length > 0

  return (
    <div className="space-y-4" data-testid="company-hierarchy-section">
      <section aria-labelledby="company-hierarchy-ancestors" className="space-y-2">
        <h3 id="company-hierarchy-ancestors" className="text-sm font-semibold text-foreground">
          {t('customers.companies.hierarchy.ancestors.title', 'Parent companies')}
        </h3>
        {hasAncestors ? (
          <Breadcrumb aria-label={t('customers.companies.hierarchy.ancestors.label', 'Company hierarchy path')}>
            <BreadcrumbList className="flex-wrap">
              {data.ancestors.map((ancestor) => (
                <React.Fragment key={ancestor.id}>
                  <BreadcrumbItem>
                    <BreadcrumbLink asChild>
                      <Link href={companyDetailHref(ancestor.id)}>
                        <Building2 className="size-4" aria-hidden />
                        {ancestor.isActive ? ancestor.displayName : `${ancestor.displayName} (${inactiveLabel})`}
                      </Link>
                    </BreadcrumbLink>
                  </BreadcrumbItem>
                  <BreadcrumbSeparator />
                </React.Fragment>
              ))}
              <BreadcrumbItem>
                <BreadcrumbPage>{companyName}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t('customers.companies.hierarchy.ancestors.empty', 'This company has no parent company.')}
          </p>
        )}
      </section>

      <section aria-labelledby="company-hierarchy-children" className="space-y-2">
        <h3 id="company-hierarchy-children" className="text-sm font-semibold text-foreground">
          {t('customers.companies.hierarchy.children.title', 'Child companies')}
        </h3>
        {total === 0 ? (
          <TabEmptyState
            title={t('customers.companies.hierarchy.children.emptyTitle', 'No child companies')}
            description={t(
              'customers.companies.hierarchy.children.emptyDescription',
              'Set this company as the parent on another company to build the group structure.',
            )}
          />
        ) : (
          <DataTable<CompanyHierarchyRef>
            embedded
            data={data.children}
            columns={columns}
            isLoading={loading}
            pagination={pagination}
            onRowClick={(row) => router.push(companyDetailHref(row.id))}
          />
        )}
      </section>
    </div>
  )
}

export default CompanyHierarchySection

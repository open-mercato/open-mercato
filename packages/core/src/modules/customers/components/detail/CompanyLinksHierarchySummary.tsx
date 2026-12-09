"use client"

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import type { CompanyOverview } from '../formConfig'

type CompanyRef = NonNullable<CompanyOverview['parentCompany']>
type CompanyHierarchySummaryPayload = {
  company: CompanyRef
  parent: CompanyRef | null
  ancestors: CompanyRef[]
  children: CompanyRef[]
  page: number
  pageSize: number
  total: number
}

const SUMMARY_CHILDREN = 5

function hierarchyTabHref(companyId: string): string {
  return `/backend/customers/companies-v2/${encodeURIComponent(companyId)}?tab=hierarchy`
}

export type CompanyLinksHierarchySummaryProps = {
  companyId: string
  refreshKey?: string | number | null
  onOpenHierarchy: () => void
}

export function CompanyLinksHierarchySummary({ companyId, refreshKey, onOpenHierarchy }: CompanyLinksHierarchySummaryProps) {
  const t = useT()
  const [data, setData] = React.useState<CompanyHierarchySummaryPayload | null>(null)
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setFailed(false)
    const params = new URLSearchParams({ page: '1', pageSize: String(SUMMARY_CHILDREN) })
    readApiResultOrThrow<CompanyHierarchySummaryPayload>(
      `/api/customers/companies/${encodeURIComponent(companyId)}/hierarchy?${params.toString()}`,
      undefined,
      { errorMessage: t('customers.companies.hierarchy.loadError', 'Could not load the company hierarchy.') },
    )
      .then((payload) => {
        if (!cancelled) setData(payload)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, refreshKey, t])

  const parent = data?.parent ?? null
  const childCount = data?.total ?? 0
  const remaining = Math.max(0, childCount - (data?.children.length ?? 0))

  if (!failed && (!data || (!parent && childCount === 0))) return null

  return (
    <section
      aria-labelledby="company-links-hierarchy-title"
      className="space-y-2 rounded-md border bg-muted/30 p-3"
      data-testid="company-links-hierarchy-summary"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id="company-links-hierarchy-title" className="text-sm font-semibold text-foreground">
          {t('customers.companyLinks.hierarchy.title', 'Corporate hierarchy')}
        </h3>
        <Button type="button" variant="ghost" size="sm" onClick={onOpenHierarchy}>
          {t('customers.companyLinks.hierarchy.open', 'Open hierarchy')}
        </Button>
      </div>
      {failed ? (
        <p className="text-sm text-muted-foreground">
          {t('customers.companies.hierarchy.loadError', 'Could not load the company hierarchy.')}
        </p>
      ) : data ? (
        <dl className="space-y-1 text-sm">
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">{t('customers.companyLinks.hierarchy.parent', 'Parent company')}</dt>
            <dd>
              {parent ? (
                <Link href={hierarchyTabHref(parent.id)} className="font-medium text-foreground hover:underline">
                  {parent.displayName}
                </Link>
              ) : (
                <span className="text-muted-foreground">{t('customers.companyLinks.hierarchy.noParent', 'None')}</span>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">
              {t('customers.companyLinks.hierarchy.children', 'Child companies ({{count}})', { count: childCount })}
            </dt>
            <dd className="flex flex-wrap gap-x-2">
              {childCount === 0 ? (
                <span className="text-muted-foreground">{t('customers.companyLinks.hierarchy.noChildren', 'None')}</span>
              ) : (
                <>
                  {data.children.map((child) => (
                    <Link key={child.id} href={hierarchyTabHref(child.id)} className="text-foreground hover:underline">
                      {child.displayName}
                    </Link>
                  ))}
                  {remaining > 0 ? (
                    <span className="text-muted-foreground">
                      {t('customers.companyLinks.hierarchy.more', '+{{count}} more', { count: remaining })}
                    </span>
                  ) : null}
                </>
              )}
            </dd>
          </div>
        </dl>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {t('customers.companyLinks.hierarchy.hint', 'The parent company is set on the company form.')}
      </p>
    </section>
  )
}

export default CompanyLinksHierarchySummary

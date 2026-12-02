"use client"

import * as React from 'react'
import { LookupSelect, type LookupSelectItem } from '@open-mercato/ui/backend/inputs/LookupSelect'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const PARENT_SEARCH_PAGE_SIZE = 20

export type CompanyParentFieldProps = {
  value: string | null
  onChange: (next: string | null) => void
  excludeCompanyId?: string | null
  disabled?: boolean
}

type CompanyListPayload = { items?: unknown[] }

function readCompanyItem(raw: unknown): { id: string; displayName: string; isActive: boolean } | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id : null
  const displayName = typeof record.display_name === 'string' ? record.display_name.trim() : ''
  if (!id || !displayName) return null
  return { id, displayName, isActive: record.is_active !== false }
}

export function buildCompanyParentSearchUrl(query: string): string {
  const params = new URLSearchParams({
    pageSize: String(PARENT_SEARCH_PAGE_SIZE),
    sortField: 'name',
    sortDir: 'asc',
  })
  if (query.length) params.set('search', query)
  return `/api/customers/companies?${params.toString()}`
}

export function CompanyParentField({ value, onChange, excludeCompanyId, disabled }: CompanyParentFieldProps) {
  const t = useT()
  const [selectedLabel, setSelectedLabel] = React.useState<{ id: string; label: string } | null>(null)
  const [labelLoadFailed, setLabelLoadFailed] = React.useState(false)
  const inactiveBadge = t('customers.companies.hierarchy.inactive', 'Inactive')
  const loadError = t('customers.companies.hierarchy.picker.loadError', 'Failed to load companies.')

  const toItem = React.useCallback(
    (company: { id: string; displayName: string; isActive: boolean }): LookupSelectItem => ({
      id: company.id,
      title: company.displayName,
      rightLabel: company.isActive ? null : inactiveBadge,
    }),
    [inactiveBadge],
  )

  React.useEffect(() => {
    setLabelLoadFailed(false)
    if (!value || selectedLabel?.id === value) return
    let cancelled = false
    readApiResultOrThrow<CompanyListPayload>(
      `/api/customers/companies?id=${encodeURIComponent(value)}&pageSize=1`,
      undefined,
      { errorMessage: loadError },
    )
      .then((payload) => {
        if (cancelled) return
        const match = (payload?.items ?? []).map(readCompanyItem).find((item) => item?.id === value)
        if (!match) return
        const label = match.isActive ? match.displayName : `${match.displayName} (${inactiveBadge})`
        setSelectedLabel({ id: value, label })
      })
      .catch(() => {
        if (!cancelled) setLabelLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [inactiveBadge, loadError, selectedLabel?.id, value])

  const fetchItems = React.useCallback(
    async (query: string): Promise<LookupSelectItem[]> => {
      const payload = await readApiResultOrThrow<CompanyListPayload>(
        buildCompanyParentSearchUrl(query),
        undefined,
        { errorMessage: loadError },
      )
      return (payload?.items ?? [])
        .map(readCompanyItem)
        .filter((item): item is NonNullable<typeof item> => item !== null && item.id !== excludeCompanyId)
        .map(toItem)
    },
    [excludeCompanyId, loadError, toItem],
  )

  const selectedHintLabel = React.useCallback(
    (id: string) => (selectedLabel?.id === id ? selectedLabel.label : id),
    [selectedLabel],
  )

  return (
    <div className="space-y-1">
      <LookupSelect
        value={value}
        onChange={(next) => onChange(next ?? null)}
        fetchItems={fetchItems}
        minQuery={1}
        disabled={disabled}
        selectedHintLabel={selectedHintLabel}
        searchPlaceholder={t('customers.companies.hierarchy.picker.placeholder', 'Search companies…')}
        clearLabel={t('customers.companies.hierarchy.picker.clear', 'Remove parent company')}
        emptyLabel={t('customers.companies.hierarchy.picker.empty', 'No matching companies')}
      />
      {labelLoadFailed ? (
        <p role="alert" className="text-xs text-status-error-text">{loadError}</p>
      ) : null}
    </div>
  )
}

export default CompanyParentField

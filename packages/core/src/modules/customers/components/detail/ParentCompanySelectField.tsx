'use client'

import * as React from 'react'
import { ChevronDown, X } from 'lucide-react'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dropdown, DropdownCaption, DropdownContent, DropdownInput, DropdownItem,
  DropdownList, DropdownTrigger,
} from '@open-mercato/ui/primitives/dropdown'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'

const PAGE_SIZE = 20
const MAX_PAGES = 5

type CompanyOption = { id: string; displayName: string; isActive: boolean }
type CompanyListPage = {
  items: { id: string; display_name?: string; displayName?: string; organization_id?: string | null; is_active?: boolean | null }[]
  totalPages: number
}

type Props = {
  companyId?: string
  organizationId: string | null
  value: string | null
  displayName: string
  onChange: (id: string | null, displayName: string) => void
  disabled?: boolean
  invalid?: boolean
  labels?: { label?: string; placeholder?: string; loadError?: string; clear?: string; selectOrganization?: string }
}

async function searchCompanies(query: string, organizationId: string, companyId: string | undefined, signal: AbortSignal) {
  const eligible = new Map<string, CompanyOption>()
  let hasMore = true
  for (let page = 1; hasMore && page <= MAX_PAGES && eligible.size < PAGE_SIZE; page++) {
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sortField: 'name', sortDir: 'asc', exactOrganizationId: organizationId })
    if (query.trim()) params.set('search', query.trim())
    const result = await readApiResultOrThrow<CompanyListPage>(`/api/customers/companies?${params}`, { signal })
    signal.throwIfAborted()
    for (const row of result.items) {
      const name = row.display_name?.trim() || row.displayName?.trim()
      if (!name || !row.id || row.id === companyId || row.organization_id !== organizationId) continue
      eligible.set(row.id, { id: row.id, displayName: name, isActive: row.is_active !== false })
      if (eligible.size === PAGE_SIZE) break
    }
    hasMore = page < result.totalPages
  }
  return {
    options: Array.from(eligible.values()).sort((left, right) => left.displayName.localeCompare(right.displayName)),
    refine: hasMore && eligible.size < PAGE_SIZE,
  }
}

export function ParentCompanySelectField({ companyId, organizationId, value, displayName, onChange, disabled, invalid, labels }: Props) {
  const t = useT()
  const scope = useOrganizationScopeDetail()
  const targetOrganizationId = companyId ? organizationId : organizationId ?? scope.organizationId
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [result, setResult] = React.useState<Awaited<ReturnType<typeof searchCompanies>> | null>(null)
  const [failed, setFailed] = React.useState(false)
  const placeholder = labels?.placeholder ?? t('customers.companies.form.parentCompany.placeholder')
  const label = labels?.label ?? t('customers.companies.form.parentCompany.label')
  const selectedName = value ? displayName || t('customers.companies.form.parentCompany.unavailable') : ''

  const previousOrganizationId = React.useRef(targetOrganizationId)
  React.useEffect(() => {
    if (previousOrganizationId.current === targetOrganizationId) return
    previousOrganizationId.current = targetOrganizationId
    setOpen(false)
    setResult(null)
    if (!companyId && value) onChange(null, '')
  }, [targetOrganizationId, companyId, value, onChange])

  React.useEffect(() => {
    if (!open || !targetOrganizationId) return
    const controller = new AbortController()
    setResult(null)
    setFailed(false)
    const timer = window.setTimeout(async () => {
      try {
        const next = await searchCompanies(query, targetOrganizationId, companyId, controller.signal)
        if (!controller.signal.aborted) setResult(next)
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        reportTelemetryError(new Error('[internal] Parent company lookup failed'), {
          module: 'customers',
          code: 'customers.parent_company_lookup_failed',
          attributes: { failure: error instanceof Error ? error.name : typeof error },
        })
        setFailed(true)
      }
    }, 200)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, query, targetOrganizationId, companyId])

  return (
    <div className="flex items-center gap-2">
      <Dropdown open={open} onOpenChange={(next) => { setOpen(next); setQuery('') }}>
        <DropdownTrigger asChild>
          <Button
            type="button"
            variant="outline"
            disabled={disabled || !targetOrganizationId}
            aria-label={selectedName ? t('customers.companies.form.parentCompany.selectedAria', { label, name: selectedName }) : label}
            aria-invalid={invalid}
            className="min-w-0 flex-1 justify-between font-normal"
          >
            <span className="truncate">
              {selectedName || (targetOrganizationId ? placeholder : labels?.selectOrganization ?? t('customers.companies.form.parentCompany.selectOrganization'))}
            </span>
            <ChevronDown className="size-4 shrink-0" aria-hidden />
          </Button>
        </DropdownTrigger>
        <DropdownContent
          align="start"
          aria-label={label}
          commandProps={{ shouldFilter: false, label }}
          // A modal Dialog cancels document-level wheel and touchmove outside its own
          // content, which would freeze this portaled list (see ComboboxInput).
          onWheel={(event) => event.stopPropagation()}
          onTouchMove={(event) => event.stopPropagation()}
        >
          <DropdownInput value={query} onValueChange={setQuery} placeholder={placeholder} aria-label={label} />
          <DropdownList>
            {failed ? <ErrorMessage label={labels?.loadError ?? t('customers.companies.form.parentCompany.loadError')} />
              : !result ? <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />
              : result.options.map((option) => (
                <DropdownItem
                  key={option.id}
                  value={option.id}
                  checked={option.id === value}
                  onSelect={(id) => {
                    if (id !== option.id) return
                    onChange(id, option.displayName)
                    setOpen(false)
                  }}
                >
                  <span className="truncate">{option.displayName}</span>
                  {option.isActive ? null : (
                    <StatusBadge variant="neutral" className="ml-auto shrink-0">
                      {t('customers.dictionaries.defaults.status.inactive')}
                    </StatusBadge>
                  )}
                </DropdownItem>
              ))}
            {result?.refine && <DropdownCaption>{t('customers.companies.form.parentCompany.refineSearch')}</DropdownCaption>}
            {result && !result.options.length && !result.refine && (
              <DropdownCaption>{t('customers.companies.form.parentCompany.noResults')}</DropdownCaption>
            )}
          </DropdownList>
        </DropdownContent>
      </Dropdown>
      {value && (
        <IconButton type="button" variant="ghost" size="sm" disabled={disabled}
          aria-label={labels?.clear ?? t('customers.companies.form.parentCompany.clear')} onClick={() => onChange(null, '')}>
          <X className="size-4" aria-hidden />
        </IconButton>
      )}
    </div>
  )
}

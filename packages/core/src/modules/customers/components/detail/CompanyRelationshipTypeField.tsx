'use client'

import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { LoadingMessage } from '@open-mercato/ui/backend/detail/LoadingMessage'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dropdown, DropdownContent, DropdownEmpty, DropdownInput, DropdownItem, DropdownList, DropdownTrigger,
} from '@open-mercato/ui/primitives/dropdown'
import { Tag } from '@open-mercato/ui/primitives/tag'
import {
  COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT,
  COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND,
  normalizeCompanyRelationshipToken,
} from '../../lib/companyRelationshipTypeConstants'

type Props = {
  id?: string
  ariaLabelledBy?: string
  companyId?: string
  organizationId: string | null
  value: string[]
  onChange: (value: string[]) => void
  autoFocus?: boolean
  disabled?: boolean
  readOnly?: boolean
  error?: string
}

type DictionaryEntry = { value: string; label: string }
type DictionaryLoad = { status: 'loading' | 'failed' } | { status: 'ready'; labels: Map<string, string> }

function ScopedTypeInput({ id, ariaLabelledBy, organizationId, value, onChange, autoFocus, disabled, readOnly, error }: Omit<Props, 'companyId'>) {
  const locale = useLocale()
  const t = useT()
  const [load, setLoad] = React.useState<DictionaryLoad>({ status: 'loading' })
  const [attempt, retry] = React.useReducer((previous: number) => previous + 1, 0)
  const previousError = React.useRef(error)

  React.useEffect(() => {
    if (error && error !== previousError.current) retry()
    previousError.current = error
  }, [error])

  React.useEffect(() => {
    if (!organizationId) return
    const controller = new AbortController()
    setLoad({ status: 'loading' })

    async function loadOptions(targetOrganizationId: string) {
      try {
        const query = new URLSearchParams({ organizationId: targetOrganizationId, locale })
        const { ok, result } = await apiCall<{ items: DictionaryEntry[] }>(
          `/api/customers/dictionaries/${COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND}?${query}`,
          { signal: controller.signal },
        )
        if (controller.signal.aborted) return
        if (!ok || !Array.isArray(result?.items)) {
          setLoad({ status: 'failed' })
          return
        }
        const labels = new Map(result.items.map(({ value, label }) => [
          normalizeCompanyRelationshipToken(value), label.trim() || value.trim(),
        ]))
        setLoad({ status: 'ready', labels })
      } catch (err) {
        if (controller.signal.aborted) return
        reportTelemetryError(err, {
          module: 'customers',
          code: 'customers.company_relationship_type_lookup_failed',
        })
        setLoad({ status: 'failed' })
      }
    }

    void loadOptions(organizationId)
    return () => controller.abort()
  }, [organizationId, locale, attempt])

  const selected = React.useMemo(() => new Set(value.map(normalizeCompanyRelationshipToken).filter(Boolean)), [value])
  const labels = load.status === 'ready' ? load.labels : undefined
  const fieldLabel = t('customers.companies.relationshipTypes.label')
  const placeholder = t('customers.companies.relationshipTypes.placeholder')
  const remove = (token: string) => onChange(Array.from(selected).filter((item) => item !== token))
  const needsLabels = !readOnly || selected.size > 0

  return (
    <div className="space-y-2">
      {selected.size > 0 && (
        <div className="flex flex-wrap gap-1">
          {Array.from(selected, (token) => {
            const label = labels?.get(token)
            return (
              <Tag
                key={token}
                shape="square"
                variant={label ? 'default' : 'neutral'}
                sublabel={labels && !label ? t('customers.companies.relationshipTypes.retained') : undefined}
                disabled={disabled}
                onRemove={readOnly ? undefined : () => remove(token)}
                removeAriaLabel={t('ui.inputs.tagsInput.removeTag', { label: label || token })}
              >
                {label || token}
              </Tag>
            )
          })}
        </div>
      )}
      {readOnly && selected.size === 0 && <p className="text-sm text-muted-foreground">{t('customers.companies.relationshipTypes.empty')}</p>}
      {!readOnly && (
        <Dropdown>
          <DropdownTrigger asChild>
            <Button
              type="button" id={id} variant="outline" aria-labelledby={ariaLabelledBy}
              aria-label={ariaLabelledBy ? undefined : fieldLabel} aria-invalid={Boolean(error)}
              disabled={disabled || !labels?.size} autoFocus={autoFocus}
              className="w-full justify-between font-normal"
            >
              {placeholder}
              <ChevronDown className="size-4" aria-hidden />
            </Button>
          </DropdownTrigger>
          <DropdownContent align="start" aria-label={fieldLabel} commandProps={{ label: fieldLabel }}>
            <DropdownInput placeholder={placeholder} aria-label={fieldLabel} />
            <DropdownList aria-multiselectable>
              <DropdownEmpty>{t('customers.companies.relationshipTypes.empty')}</DropdownEmpty>
              {labels && Array.from(labels, ([token, label]) => {
                const checked = selected.has(token)
                return (
                  <DropdownItem
                    key={token} value={token} keywords={[label]} checked={checked} aria-checked={checked}
                    disabled={disabled || (!checked && selected.size >= COMPANY_RELATIONSHIP_TYPE_MAX_DISTINCT)}
                    onSelect={() => checked ? remove(token) : onChange([...selected, token])}
                  >
                    {label}
                  </DropdownItem>
                )
              })}
            </DropdownList>
          </DropdownContent>
        </Dropdown>
      )}
      {!readOnly && !organizationId && <p className="text-sm text-muted-foreground">{t('customers.companies.relationshipTypes.organizationRequired')}</p>}
      {needsLabels && organizationId && load.status === 'loading' && <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />}
      {!readOnly && labels?.size === 0 && <p className="text-sm text-muted-foreground">{t('customers.companies.relationshipTypes.empty')}</p>}
      {needsLabels && load.status === 'failed' && (
        <ErrorMessage
          label={t('customers.companies.relationshipTypes.loadError')}
          action={<Button type="button" size="sm" variant="outline" onClick={retry}>{t('customers.companies.detail.error.retry')}</Button>}
        />
      )}
    </div>
  )
}

export function CompanyRelationshipTypeField({ companyId, organizationId, value, onChange, ...props }: Props) {
  const scope = useOrganizationScopeDetail()
  const targetOrganizationId = companyId ? organizationId : organizationId ?? scope.organizationId
  const scopeKey = `${scope.tenantId ?? ''}/${targetOrganizationId ?? ''}`
  const previousScope = React.useRef(scopeKey)

  React.useEffect(() => {
    if (previousScope.current === scopeKey) return
    previousScope.current = scopeKey
    if (!companyId && value.length) onChange([])
  }, [scopeKey, companyId, value.length, onChange])

  return <ScopedTypeInput key={scopeKey} {...props} organizationId={targetOrganizationId} value={value} onChange={onChange} />
}

'use client'

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { Button } from '@open-mercato/ui/primitives/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { DEAL_TYPE_ROUTE_KIND } from '../../lib/dealTypeConstants'
import { useCustomerDictionary } from './hooks/useCustomerDictionary'
import { isCustomerDictionaryOrganizationRequired } from './utils'

type DealTypeFieldProps = {
  id?: string
  value: string | null | undefined
  onChange: (next: string | null) => void
  organizationId?: string | null
  mode: 'create' | 'edit'
  disabled?: boolean
  ariaLabelledBy?: string
}

const TOKEN_PREFIX = 'token:'

export function DealTypeField({ id, value, onChange, organizationId, mode, disabled, ariaLabelledBy }: DealTypeFieldProps) {
  const translate = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const dictionary = useCustomerDictionary(DEAL_TYPE_ROUTE_KIND, scopeVersion, organizationId)
  const organizationRequired = isCustomerDictionaryOrganizationRequired(dictionary.error)
  const previousScope = React.useRef({ scopeVersion, organizationId })
  const hintId = React.useId()

  React.useEffect(() => {
    const previous = previousScope.current
    previousScope.current = { scopeVersion, organizationId }
    if (mode === 'create' && value && (previous.scopeVersion !== scopeVersion || previous.organizationId !== organizationId)) {
      onChange(null)
    }
  }, [scopeVersion, organizationId, mode, value, onChange])

  React.useEffect(() => {
    if (dictionary.error && !organizationRequired) {
      reportTelemetryError(dictionary.error, { module: 'customers', code: 'customers.deal_type_lookup_failed' })
    }
  }, [dictionary.error, organizationRequired])

  const entries = dictionary.error ? [] : dictionary.data?.entries ?? []
  const retained = value && !entries.some((entry) => entry.value === value)
  const unspecified = translate('customers.deals.dealType.unspecified')
  const selected = value === undefined ? '' : value ? TOKEN_PREFIX + value : 'none'

  return (
    <div className="space-y-2">
      <Select
        value={selected}
        disabled={disabled || dictionary.isLoading || Boolean(dictionary.error)}
        onValueChange={(encoded) => {
          if (encoded === 'none') onChange(null)
          else if (encoded.startsWith(TOKEN_PREFIX)) onChange(encoded.slice(TOKEN_PREFIX.length))
        }}
      >
        <SelectTrigger
          id={id}
          aria-label={ariaLabelledBy ? undefined : translate('customers.deals.fields.dealType')}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={organizationRequired ? hintId : undefined}
        >
          {dictionary.isLoading ? <Spinner size="sm" /> : null}
          <SelectValue placeholder={unspecified} />
        </SelectTrigger>
        <SelectContent className="w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-content-available-width)]">
          {retained ? (
            <SelectItem value={TOKEN_PREFIX + value}>
              <span className="min-w-0 truncate" title={value}>{value}</span>
              {dictionary.isSuccess ? (
                <>
                  {' '}
                  <span className="shrink-0">({translate('customers.deals.dealType.notInList')})</span>
                </>
              ) : null}
            </SelectItem>
          ) : null}
          <SelectItem value="none">{unspecified}</SelectItem>
          {entries.map((entry) => (
            <SelectItem key={entry.value} value={TOKEN_PREFIX + entry.value}>{entry.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {organizationRequired ? (
        <p id={hintId} className="text-sm text-muted-foreground">{translate('customers.deals.dealType.organizationRequired')}</p>
      ) : dictionary.error ? (
        <ErrorMessage
          label={translate('customers.deals.dealType.loadError')}
          action={
            <Button type="button" variant="outline" size="sm" onClick={() => void dictionary.refetch()}>
              {translate('customers.deals.create.stagesRetry')}
            </Button>
          }
        />
      ) : null}
    </div>
  )
}

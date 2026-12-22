"use client"

import * as React from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import type { CompanyLinkTypeOrganization } from './useCompanyLinkTypeOrganizations'

const ALL_ORGANIZATIONS = 'all'

export type CompanyLinkTypeOrganizationSelectProps = {
  value: string | null
  options: CompanyLinkTypeOrganization[]
  onChange: (organizationId: string | null) => void
  /** Adds an entry that clears the choice; without it the select starts empty. */
  allLabel?: string
  placeholder?: string
  triggerProps?: Pick<React.ComponentProps<typeof SelectTrigger>, 'id' | 'className' | 'aria-label'> & { 'data-testid'?: string }
}

export function CompanyLinkTypeOrganizationSelect({
  value,
  options,
  onChange,
  allLabel,
  placeholder,
  triggerProps,
}: CompanyLinkTypeOrganizationSelectProps) {
  return (
    <Select
      value={value ?? (allLabel ? ALL_ORGANIZATIONS : '')}
      onValueChange={(next) => onChange(next === ALL_ORGANIZATIONS ? null : next)}
    >
      <SelectTrigger {...triggerProps}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {allLabel ? <SelectItem value={ALL_ORGANIZATIONS}>{allLabel}</SelectItem> : null}
        {options.map((option) => (
          <SelectItem key={option.id} value={option.id}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

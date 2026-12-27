'use client'

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { useDetailReadOnly } from '@open-mercato/ui/backend/detail/DetailReadOnly'
import { Button } from '@open-mercato/ui/primitives/button'
import { renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { RELATIONSHIP_HEALTH_MAX_LENGTH, RELATIONSHIP_HEALTH_ROUTE_KIND } from '../../lib/relationshipHealthConstants'
import { useCustomerDictionary } from './hooks/useCustomerDictionary'
import { findRelationshipHealthEntry, resolveEffectiveRelationshipHealth } from './relationshipHealthDisplay'

type HealthProps = {
  native?: string | null
  legacy?: string | null
  organizationId?: string | null
}

export function RelationshipHealthBadge(props: HealthProps) {
  const translate = useT()
  const { value, source } = resolveEffectiveRelationshipHealth(props)
  const scopeVersion = useOrganizationScopeVersion()
  const { data } = useCustomerDictionary(RELATIONSHIP_HEALTH_ROUTE_KIND, scopeVersion, props.organizationId, Boolean(value))
  if (!value) return null
  const entry = findRelationshipHealthEntry(data?.map, value)
  const color = entry?.color
  return (
    <Badge
      variant="outline"
      className="gap-1 text-xs font-medium"
      style={color ? { color, borderColor: color, backgroundColor: `${color}1A` } : undefined}
      leadingIcon={entry?.icon ? renderDictionaryIcon(entry.icon, 'size-3') : undefined}
    >
      {entry?.label ?? value}
      {source === 'legacy' ? <span>({translate('customers.relationshipHealth.notReconciled')})</span> : null}
    </Badge>
  )
}

type LegacyAlertProps = HealthProps & {
  disabled?: boolean
  promotable?: boolean
  onChange: (value: string | null) => void
}

export function RelationshipHealthLegacyAlert(props: LegacyAlertProps) {
  const readOnly = useDetailReadOnly()
  const translate = useT()
  const { value, source } = resolveEffectiveRelationshipHealth(props)
  const scopeVersion = useOrganizationScopeVersion()
  const { data } = useCustomerDictionary(RELATIONSHIP_HEALTH_ROUTE_KIND, scopeVersion, props.organizationId, source === 'legacy')
  if (source !== 'legacy' || !value) return null
  const label = findRelationshipHealthEntry(data?.map, value)?.label ?? value
  const promotable = props.promotable ?? value.length <= RELATIONSHIP_HEALTH_MAX_LENGTH
  return (
    <Alert status="warning" size="default">
      <AlertTitle>{translate('customers.relationshipHealth.notReconciled')}</AlertTitle>
      <AlertDescription>
        {translate('customers.relationshipHealth.legacyValue', { value: label })}
        {promotable ? null : <p className="mt-1">{translate('customers.relationshipHealth.legacyNotPromotable')}</p>}
        {!readOnly ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {promotable ? (
              <Button type="button" size="sm" disabled={props.disabled} onClick={() => props.onChange(value)}>
                {translate('customers.relationshipHealth.useValue')}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="outline" disabled={props.disabled} onClick={() => props.onChange(null)}>
              {translate('customers.relationshipHealth.clearLegacy')}
            </Button>
          </div>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}

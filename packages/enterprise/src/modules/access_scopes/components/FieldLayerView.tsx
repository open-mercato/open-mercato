"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { AccessScopeEffectiveAccessField, AccessScopeEffectiveAccessFieldsLayer } from '../data/validators'

const levelVariant: Record<AccessScopeEffectiveAccessField['level'], StatusBadgeVariant> = {
  editable: 'success',
  read_only: 'info',
  masked: 'warning',
  hidden: 'error',
}

export function useFieldLevelLabels(): Record<AccessScopeEffectiveAccessField['level'], string> {
  const t = useT()
  return {
    editable: t('access_scopes.fieldPolicies.level.editable', 'Visible and editable'),
    read_only: t('access_scopes.fieldPolicies.level.read_only', 'Read-only'),
    masked: t('access_scopes.fieldPolicies.level.masked', 'Masked'),
    hidden: t('access_scopes.fieldPolicies.level.hidden', 'Hidden'),
  }
}

function FieldRow({
  item,
  organizationName,
}: {
  item: AccessScopeEffectiveAccessField
  organizationName: (id: string) => string
}) {
  const t = useT()
  const levels = useFieldLevelLabels()
  const reasons: Record<AccessScopeEffectiveAccessField['reason'], string> = {
    policy: t('access_scopes.effectiveAccess.fields.reason.policy', 'The field policy applies and no unlocking feature lifts it in this company.'),
    reveal_feature: t('access_scopes.effectiveAccess.fields.reason.revealFeature', 'A reveal feature in this company shows the value; no edit feature applies.'),
    edit_feature: t('access_scopes.effectiveAccess.fields.reason.editFeature', 'An edit feature in this company makes the field editable.'),
    requires_action: t('access_scopes.effectiveAccess.fields.reason.requiresAction', 'The user may reveal the value, but the policy keeps it masked until they choose Reveal.'),
    derived: t('access_scopes.effectiveAccess.fields.reason.derived', 'Computed from {sources}; the strictest source decides.', {
      sources: (item.derivedFrom ?? []).join(', '),
    }),
    record_read_only: t('access_scopes.effectiveAccess.fields.reason.recordReadOnly', 'The user cannot change this record, so the field is read-only.'),
  }
  const scopeLabel = (organizationIds: string[] | null) => {
    if (organizationIds === null) return t('access_scopes.effectiveAccess.allCompanies', 'All companies')
    if (organizationIds.length === 0) return t('access_scopes.effectiveAccess.fields.nowhere', 'nowhere')
    return organizationIds.map(organizationName).join(', ')
  }
  return (
    <li className="space-y-1 rounded-md border border-border p-3" data-testid={`effective-access-field-${item.field}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm">{item.field}</span>
        <StatusBadge variant={levelVariant[item.level]}>{levels[item.level]}</StatusBadge>
      </div>
      <p className="text-sm text-muted-foreground">{reasons[item.reason]}</p>
      {item.derivedFrom === null ? (
        <p className="text-xs text-muted-foreground">
          {t('access_scopes.effectiveAccess.fields.unlocks', 'Reveal: {reveal} · Edit: {edit}', {
            reveal: item.defaultAccess === 'read_only' ? t('access_scopes.effectiveAccess.fields.notNeeded', 'not needed') : scopeLabel(item.reveal.organizationIds),
            edit: scopeLabel(item.edit.organizationIds),
          })}
        </p>
      ) : null}
    </li>
  )
}

export function FieldLayerDetails({
  layer,
  organizationName,
}: {
  layer: AccessScopeEffectiveAccessFieldsLayer
  organizationName: (id: string) => string
}) {
  const t = useT()
  if (layer.status === 'not_applicable') {
    return (
      <p className="text-sm text-muted-foreground">
        {t('access_scopes.effectiveAccess.fields.notApplicable', '{entity} has no protected fields.', { entity: layer.entityId })}
      </p>
    )
  }
  if (layer.status === 'open') {
    return (
      <p className="text-sm text-muted-foreground">
        {t('access_scopes.effectiveAccess.fields.open', 'No field policy is stored for {entity}, so every field is visible.', { entity: layer.entityId })}
      </p>
    )
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">
        {layer.recordFound === false
          ? t('access_scopes.effectiveAccess.relationship.recordNotFound', 'The record was not found.')
          : layer.organizationId
            ? t('access_scopes.effectiveAccess.fields.inCompany', 'Levels in {company}.', { company: organizationName(layer.organizationId) })
            : t('access_scopes.effectiveAccess.fields.tenantWide', 'No company chosen: only grants for all companies unlock fields.')}
      </p>
      <ul className="space-y-2">
        {layer.items.map((item) => <FieldRow key={item.field} item={item} organizationName={organizationName} />)}
      </ul>
    </div>
  )
}

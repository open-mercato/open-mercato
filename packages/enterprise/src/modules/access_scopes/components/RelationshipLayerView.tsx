"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type {
  AccessScopeEffectiveAccessBroadGrant,
  AccessScopeEffectiveAccessRecordShares,
  AccessScopeEffectiveAccessRelationshipDetail,
  AccessScopeEffectiveAccessShare,
  AccessScopeRecordRelation,
} from '../data/validators'
import { useEntityLabel, usePresetLabel } from './visibilityLabels'

function useRelationLabel(): (relation: AccessScopeRecordRelation | 'none') => string {
  const t = useT()
  return React.useCallback((relation: AccessScopeRecordRelation | 'none') => {
    switch (relation) {
      case 'own':
        return t('access_scopes.effectiveAccess.relationship.relation.own', 'Own record')
      case 'assigned':
        return t('access_scopes.effectiveAccess.relationship.relation.assigned', 'Assigned to the user')
      case 'team':
        return t('access_scopes.effectiveAccess.relationship.relation.team', 'Team record')
      case 'subordinate':
        return t('access_scopes.effectiveAccess.relationship.relation.subordinate', 'Record of a subordinate')
      case 'none':
        return t('access_scopes.effectiveAccess.relationship.relation.none', 'No relationship')
    }
  }, [t])
}

function BroadGrantLine({
  label,
  grant,
  organizationName,
}: {
  label: string
  grant: AccessScopeEffectiveAccessBroadGrant
  organizationName: (id: string) => string
}) {
  const t = useT()
  if (!grant.feature) {
    return (
      <li className="text-sm text-muted-foreground">
        {t('access_scopes.effectiveAccess.relationship.broadNoFeature', '{label}: no broad grant is declared.', { label })}
      </li>
    )
  }
  const reach = grant.scope === 'everywhere'
    ? t('access_scopes.effectiveAccess.relationship.broadEverywhere', 'held in all companies, so the rule is bypassed')
    : grant.scope === 'some'
      ? t('access_scopes.effectiveAccess.relationship.broadSome', 'held in: {companies}', {
        companies: grant.organizationIds.map(organizationName).join(', '),
      })
      : t('access_scopes.effectiveAccess.relationship.broadNone', 'not held')
  return (
    <li className="text-sm text-muted-foreground" data-testid="effective-access-broad-grant">
      {t('access_scopes.effectiveAccess.relationship.broadLine', '{label} ({feature}): {reach}', { label, feature: grant.feature, reach })}
    </li>
  )
}

function useShareGranteeLabel(): (share: AccessScopeEffectiveAccessShare) => string {
  const t = useT()
  return React.useCallback((share: AccessScopeEffectiveAccessShare) => {
    const name = share.granteeLabel ?? share.granteeId
    if (share.granteeKind === 'team') return t('access_scopes.effectiveAccess.shares.viaTeam', 'Through the team {name}', { name })
    if (share.granteeKind === 'role') return t('access_scopes.effectiveAccess.shares.viaRole', 'Through the role {name}', { name })
    return t('access_scopes.effectiveAccess.shares.direct', 'Shared with the user directly')
  }, [t])
}

export function RecordSharesDetails({ shares }: { shares: AccessScopeEffectiveAccessRecordShares }) {
  const t = useT()
  const granteeLabel = useShareGranteeLabel()
  const levelLabel = (access: AccessScopeEffectiveAccessShare['access']) => access === 'edit'
    ? t('access_scopes.recordShares.level.edit', 'Can edit')
    : t('access_scopes.recordShares.level.read', 'Can view')
  const admits: string[] = []
  if (shares.admitsRead) admits.push(t('access_scopes.effectiveAccess.shares.admitsRead', 'A share is what lets this user read the record.'))
  if (shares.admitsWrite) admits.push(t('access_scopes.effectiveAccess.shares.admitsWrite', 'A share is what lets this user change the record.'))
  return (
    <div className="space-y-2 border-t border-border pt-2" data-testid="effective-access-relationship-shares">
      <p className="text-sm font-medium">{t('access_scopes.effectiveAccess.shares.title', 'Shares')}</p>
      {shares.items.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="effective-access-shares-empty">
          {t('access_scopes.effectiveAccess.shares.none', 'No share gives this user access to the record.')}
        </p>
      ) : (
        <ul className="space-y-1">
          {shares.items.map((share) => (
            <li key={share.shareId} className="flex flex-wrap items-center justify-between gap-2 text-sm" data-testid="effective-access-share">
              <span>{granteeLabel(share)}</span>
              <StatusBadge variant={share.access === 'edit' ? 'info' : 'neutral'}>{levelLabel(share.access)}</StatusBadge>
            </li>
          ))}
        </ul>
      )}
      {admits.map((line) => (
        <p key={line} className="text-sm" data-testid="effective-access-share-admits">{line}</p>
      ))}
      {shares.items.length > 0 && admits.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="effective-access-share-redundant">
          {t('access_scopes.effectiveAccess.shares.redundant', 'The user already has this access through other rules, so the shares change nothing.')}
        </p>
      ) : null}
    </div>
  )
}

export function RelationshipLayerDetails({
  layer,
  organizationName,
}: {
  layer: AccessScopeEffectiveAccessRelationshipDetail
  organizationName: (id: string) => string
}) {
  const t = useT()
  const presetLabel = usePresetLabel()
  const entityLabel = useEntityLabel()
  const relationLabel = useRelationLabel()
  if (layer.status === 'not_applicable') {
    return (
      <p className="text-sm text-muted-foreground" data-testid="effective-access-relationship-not-applicable">
        {t('access_scopes.effectiveAccess.relationship.notApplicable', '{entity} has no relationship rules.', { entity: entityLabel(layer.entityId) })}
      </p>
    )
  }
  const allowedLabel = (value: boolean | null) => value
    ? t('access_scopes.effectiveAccess.status.allowed', 'Allowed')
    : t('access_scopes.effectiveAccess.status.denied', 'Denied')
  return (
    <div className="space-y-3" data-testid="effective-access-relationship">
      {layer.policy ? (
        <p className="text-sm" data-testid="effective-access-relationship-policy">
          {t('access_scopes.effectiveAccess.relationship.policy', '{entity}: read {read}, change {write}.', {
            entity: entityLabel(layer.entityId),
            read: presetLabel(layer.policy.readPreset),
            write: presetLabel(layer.policy.writePreset),
          })}
          {layer.policy.configured ? null : (
            <span className="text-muted-foreground">
              {` ${t('access_scopes.effectiveAccess.relationship.policyDefault', 'No policy is stored, so the default applies.')}`}
            </span>
          )}
        </p>
      ) : null}
      {layer.broadGrant ? (
        <ul className="space-y-1">
          <BroadGrantLine
            label={t('access_scopes.effectiveAccess.relationship.broadRead', 'View all')}
            grant={layer.broadGrant.read}
            organizationName={organizationName}
          />
          <BroadGrantLine
            label={t('access_scopes.effectiveAccess.relationship.broadWrite', 'Change all')}
            grant={layer.broadGrant.write}
            organizationName={organizationName}
          />
        </ul>
      ) : null}
      {layer.reach ? (
        <ul className="space-y-1 text-sm text-muted-foreground" data-testid="effective-access-relationship-reach">
          {layer.reach.team !== null ? (
            <li>{t('access_scopes.effectiveAccess.relationship.teamReach', 'Team members: {count}', { count: layer.reach.team })}</li>
          ) : null}
          {layer.reach.subordinates !== null ? (
            <li>
              {t('access_scopes.effectiveAccess.relationship.subordinateReach', 'Subordinates within {depth} levels: {count}', {
                depth: layer.reach.depthCap,
                count: layer.reach.subordinates,
              })}
            </li>
          ) : null}
        </ul>
      ) : null}
      {layer.reach?.overReachCap ? (
        <Alert status="warning" data-testid="effective-access-relationship-over-cap">
          <AlertDescription>
            {t('access_scopes.effectiveAccess.relationship.overReachCap', 'This user manages {total} people, more than the limit of {cap}. Only the closest {cap} count as subordinates.', {
              total: layer.reach.subordinatesTotal ?? 0,
              cap: layer.reach.reachCap,
            })}
          </AlertDescription>
        </Alert>
      ) : null}
      {layer.record ? (
        <div className="space-y-2 rounded-md border border-border p-3" data-testid="effective-access-relationship-record">
          {!layer.record.found ? (
            <p className="text-sm text-muted-foreground">
              {t('access_scopes.effectiveAccess.relationship.recordNotFound', 'The record was not found.')}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium" data-testid="effective-access-relationship-relation">
                  {relationLabel(layer.record.relation ?? 'none')}
                </span>
                <div className="flex flex-wrap gap-2">
                  <StatusBadge variant={layer.record.read ? 'success' : 'error'}>
                    {t('access_scopes.effectiveAccess.relationship.recordRead', 'Read: {result}', { result: allowedLabel(layer.record.read) })}
                  </StatusBadge>
                  <StatusBadge variant={layer.record.write ? 'success' : 'error'}>
                    {t('access_scopes.effectiveAccess.relationship.recordWrite', 'Change: {result}', { result: allowedLabel(layer.record.write) })}
                  </StatusBadge>
                </div>
              </div>
              {layer.record.matches.length > 1 ? (
                <p className="text-xs text-muted-foreground">
                  {t('access_scopes.effectiveAccess.relationship.recordMatches', 'Also matches: {relations}', {
                    relations: layer.record.matches.slice(1).map((relation) => relationLabel(relation)).join(', '),
                  })}
                </p>
              ) : null}
              {layer.record.shares ? <RecordSharesDetails shares={layer.record.shares} /> : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

export default RelationshipLayerDetails

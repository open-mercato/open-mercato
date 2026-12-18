"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import {
  ACCESS_SCOPE_ALL,
  type AccessScopeEffectiveAccessDimension,
  type AccessScopeEffectiveAccessGrant,
  type AccessScopeEffectiveAccessResponse,
} from '../data/validators'
import { RelationshipLayerDetails } from './RelationshipLayerView'
import { FieldLayerDetails } from './FieldLayerView'

type LayerStatus = 'allowed' | 'denied' | 'not_applicable' | 'not_evaluated' | 'restricted' | 'unrestricted' | 'open' | 'bypassed'

const statusVariant: Record<LayerStatus, StatusBadgeVariant> = {
  allowed: 'success',
  denied: 'error',
  not_applicable: 'neutral',
  not_evaluated: 'neutral',
  restricted: 'info',
  unrestricted: 'success',
  open: 'success',
  bypassed: 'success',
}

function LayerStatusBadge({ status }: { status: LayerStatus }) {
  const t = useT()
  const labels: Record<LayerStatus, string> = {
    allowed: t('access_scopes.effectiveAccess.status.allowed', 'Allowed'),
    denied: t('access_scopes.effectiveAccess.status.denied', 'Denied'),
    not_applicable: t('access_scopes.effectiveAccess.status.notApplicable', 'Not applicable'),
    not_evaluated: t('access_scopes.effectiveAccess.status.notEvaluated', 'Not evaluated yet'),
    restricted: t('access_scopes.effectiveAccess.status.restricted', 'Restricted'),
    unrestricted: t('access_scopes.effectiveAccess.status.unrestricted', 'Unrestricted'),
    open: t('access_scopes.effectiveAccess.status.open', 'Open'),
    bypassed: t('access_scopes.effectiveAccess.status.bypassed', 'Bypassed by a broad grant'),
  }
  return <StatusBadge variant={statusVariant[status]} dot>{labels[status]}</StatusBadge>
}

function LayerSection({
  title,
  status,
  testId,
  children,
}: {
  title: string
  status: LayerStatus
  testId: string
  children?: React.ReactNode
}) {
  return (
    <section className="space-y-3 rounded-lg border border-border p-4" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <LayerStatusBadge status={status} />
      </div>
      {children}
    </section>
  )
}

function useOriginLabel() {
  const t = useT()
  return React.useCallback((origin: AccessScopeEffectiveAccessGrant['origin']) => {
    switch (origin) {
      case 'oss_role_acl':
        return t('access_scopes.effectiveAccess.origin.ossRoleAcl', 'Role permissions')
      case 'oss_user_acl':
        return t('access_scopes.effectiveAccess.origin.ossUserAcl', 'Custom user permissions')
      case 'role_assignment':
        return t('access_scopes.effectiveAccess.origin.roleAssignment', 'Limit scope of a role assignment')
      case 'role':
        return t('access_scopes.effectiveAccess.origin.role', 'Default scope of a role')
      case 'user':
        return t('access_scopes.effectiveAccess.origin.user', 'User scoped grant')
    }
  }, [t])
}

function GrantRow({
  grant,
  organizationName,
}: {
  grant: AccessScopeEffectiveAccessGrant
  organizationName: (id: string) => string
}) {
  const t = useT()
  const originLabel = useOriginLabel()
  const companies = grant.organizationIds === null || grant.organizationIds.includes(ACCESS_SCOPE_ALL)
    ? t('access_scopes.effectiveAccess.allCompanies', 'All companies')
    : grant.organizationIds.length === 0
      ? t('access_scopes.effectiveAccess.noCompanies', 'No companies')
      : grant.organizationIds.map(organizationName).join(', ')
  const effect: { label: string; variant: StatusBadgeVariant } = !grant.applies
    ? { label: t('access_scopes.effectiveAccess.effect.replaced', 'Replaced by a replacing grant'), variant: 'neutral' }
    : grant.coversOrganization === false
      ? { label: t('access_scopes.effectiveAccess.effect.otherCompanies', 'Applies to other companies'), variant: 'warning' }
      : { label: t('access_scopes.effectiveAccess.effect.decides', 'Decides'), variant: 'success' }
  return (
    <li className="space-y-1 rounded-md border border-border p-3" data-testid="effective-access-grant">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium">
          {originLabel(grant.origin)}
          {grant.subjectLabel ? <span className="text-muted-foreground">{` · ${grant.subjectLabel}`}</span> : null}
        </div>
        <StatusBadge variant={effect.variant}>{effect.label}</StatusBadge>
      </div>
      <div className="text-sm text-muted-foreground">
        {t('access_scopes.effectiveAccess.grantCompanies', 'Companies: {companies}', { companies })}
      </div>
      {grant.featurePatterns && grant.featurePatterns.length > 0 ? (
        <div className="text-sm text-muted-foreground">
          {t('access_scopes.effectiveAccess.grantFeatures', 'Features: {features}', { features: grant.featurePatterns.join(', ') })}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
        {grant.includeDescendants ? <span>{t('access_scopes.effectiveAccess.includesChildren', 'Includes child companies')}</span> : null}
        {grant.replacesGeneral ? <span>{t('access_scopes.effectiveAccess.replacesGeneral', 'Replaces general scope')}</span> : null}
      </div>
    </li>
  )
}

function DimensionRow({ dimension }: { dimension: AccessScopeEffectiveAccessDimension }) {
  const t = useT()
  const originLabel = useOriginLabel()
  const label = dimension.label ?? (dimension.labelKey ? t(dimension.labelKey, dimension.code) : dimension.code)
  return (
    <li className="space-y-2 rounded-md border border-border p-3" data-testid="effective-access-dimension">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium">{label}</div>
        <StatusBadge variant={dimension.unrestricted ? 'success' : 'info'}>
          {dimension.unrestricted
            ? t('access_scopes.effectiveAccess.dimensionAll', 'All values')
            : t('access_scopes.effectiveAccess.dimensionValues', 'Only listed values')}
        </StatusBadge>
      </div>
      {!dimension.unrestricted ? (
        <div className="text-sm text-muted-foreground">
          {t('access_scopes.effectiveAccess.dimensionResult', 'Allowed values: {values}', { values: dimension.values.join(', ') })}
        </div>
      ) : null}
      <ul className="space-y-1">
        {dimension.grants.map((grant, index) => (
          <li key={grant.grantId ?? `${grant.origin}:${grant.subjectId ?? ''}:${index}`} className="text-xs text-muted-foreground">
            {originLabel(grant.origin)}
            {grant.subjectLabel ? ` · ${grant.subjectLabel}` : ''}
            {': '}
            {grant.values.includes(ACCESS_SCOPE_ALL)
              ? t('access_scopes.effectiveAccess.dimensionAll', 'All values')
              : grant.values.join(', ')}
          </li>
        ))}
      </ul>
    </li>
  )
}

export function EffectiveAccessReportView({ report }: { report: AccessScopeEffectiveAccessResponse }) {
  const t = useT()
  const companies = report.layers.companies
  const restrictions = report.layers.restrictions
  const relationship = report.layers.relationship
  const names = React.useMemo(
    () => new Map(companies.organizations.map((organization) => [organization.id, organization.name])),
    [companies.organizations],
  )
  const organizationName = React.useCallback((id: string) => names.get(id) ?? id, [names])
  const noteLabels: Record<AccessScopeEffectiveAccessResponse['notes'][number], string> = {
    super_admin: t('access_scopes.effectiveAccess.notes.superAdmin', 'This user is a super administrator.'),
    oss_scope: t('access_scopes.effectiveAccess.notes.ossScope', 'No access scope grants apply, so the standard role and user permissions decide.'),
    api_keys_clamped: t('access_scopes.effectiveAccess.notes.apiKeys', 'API keys of this user never reach beyond this access.'),
  }
  const decisionAllowed = report.decision === 'allowed'

  return (
    <div className="space-y-4" data-testid="effective-access-report">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge variant={decisionAllowed ? 'success' : 'error'} dot>
          {decisionAllowed
            ? t('access_scopes.effectiveAccess.decision.allowed', 'Allowed')
            : t('access_scopes.effectiveAccess.decision.denied', 'Denied')}
        </StatusBadge>
        <span className="text-sm text-muted-foreground">
          {report.organizationId
            ? t('access_scopes.effectiveAccess.summaryOrganization', '{user} · {feature} · in {organization}', {
              user: report.userLabel,
              feature: report.feature,
              organization: organizationName(report.organizationId),
            })
            : t('access_scopes.effectiveAccess.summaryAnyOrganization', '{user} · {feature} · in any company', {
              user: report.userLabel,
              feature: report.feature,
            })}
        </span>
      </div>
      {!report.complete ? (
        <p className="text-sm text-muted-foreground">
          {t('access_scopes.effectiveAccess.incompleteRelationship', 'Choose a record type to evaluate relationship rules and field access.')}
        </p>
      ) : null}
      {report.notes.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground" data-testid="effective-access-notes">
          {report.notes.map((note) => <li key={note}>{noteLabels[note]}</li>)}
        </ul>
      ) : null}

      <LayerSection
        title={t('access_scopes.effectiveAccess.layers.feature', 'Feature')}
        status={report.layers.feature.status}
        testId="effective-access-layer-feature"
      >
        <p className="text-sm text-muted-foreground">
          {report.layers.feature.status === 'allowed'
            ? t('access_scopes.effectiveAccess.featureGranted', 'The user holds this feature.')
            : t('access_scopes.effectiveAccess.featureMissing', 'No role or grant of the user includes this feature.')}
        </p>
      </LayerSection>

      <LayerSection
        title={t('access_scopes.effectiveAccess.layers.companies', 'Companies')}
        status={companies.status}
        testId="effective-access-layer-companies"
      >
        <p className="text-sm">
          {companies.organizationIds === null
            ? t('access_scopes.effectiveAccess.companiesAll', 'Works in all companies for this feature.')
            : companies.organizations.length === 0
              ? t('access_scopes.effectiveAccess.companiesNone', 'Works in no company for this feature.')
              : t('access_scopes.effectiveAccess.companiesList', 'Works in: {companies}', {
                companies: companies.organizations.map((organization) => organization.name).join(', '),
              })}
        </p>
        {companies.replacingApplied ? (
          <p className="text-sm text-muted-foreground">
            {t('access_scopes.effectiveAccess.replacingApplied', 'A replacing grant applies, so other grants for this feature are ignored.')}
          </p>
        ) : null}
        {companies.source === 'grants' && companies.grants.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('access_scopes.effectiveAccess.noCoveringGrants', 'No grant covers this feature.')}
          </p>
        ) : null}
        {companies.grants.length > 0 ? (
          <ul className="space-y-2">
            {companies.grants.map((grant, index) => (
              <GrantRow key={grant.grantId ?? `${grant.origin}:${grant.subjectId ?? ''}:${index}`} grant={grant} organizationName={organizationName} />
            ))}
          </ul>
        ) : null}
      </LayerSection>

      <LayerSection
        title={t('access_scopes.effectiveAccess.layers.restrictions', 'Restrictions')}
        status={restrictions.status}
        testId="effective-access-layer-restrictions"
      >
        {restrictions.status === 'not_applicable' ? null : restrictions.dimensions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('access_scopes.effectiveAccess.restrictionsNone', 'No grant restricts records by a dimension for this feature.')}
          </p>
        ) : (
          <ul className="space-y-2">
            {restrictions.dimensions.map((dimension) => <DimensionRow key={dimension.code} dimension={dimension} />)}
          </ul>
        )}
      </LayerSection>
      <LayerSection
        title={t('access_scopes.effectiveAccess.layers.relationship', 'Relationship')}
        status={relationship.status}
        testId="effective-access-layer-relationship"
      >
        {relationship.status === 'not_evaluated' ? null : (
          <RelationshipLayerDetails layer={relationship} organizationName={organizationName} />
        )}
      </LayerSection>
      <LayerSection
        title={t('access_scopes.effectiveAccess.layers.fields', 'Fields')}
        status={report.layers.fields.status}
        testId="effective-access-layer-fields"
      >
        {report.layers.fields.status === 'not_evaluated' ? null : (
          <FieldLayerDetails layer={report.layers.fields} organizationName={organizationName} />
        )}
      </LayerSection>
    </div>
  )
}

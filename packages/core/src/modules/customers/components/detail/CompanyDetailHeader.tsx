"use client"

import * as React from 'react'
import { Phone, Mail, Trash2, Globe, Pencil, MapPin } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'
import { CompanyTagsDialog } from './CompanyTagsDialog'
import { CompanyDetailHeaderAvatar } from './DetailHeaderAvatar'
import { ObjectHistoryButton } from './ObjectHistoryButton'
import { invalidateCustomerDictionary, useCustomerDictionary } from './hooks/useCustomerDictionary'
import { renderDictionaryIcon } from '../../../dictionaries/components/dictionaryAppearance'
import type { TagSummary } from './types'
import type { TagsSectionController } from '@open-mercato/ui/backend/detail'
import type { CompanyOverview } from '../formConfig'
import type { CustomerDictionaryMap } from '@open-mercato/core/modules/customers/lib/dictionaries'
import { formatFallbackLabel } from './utils'
import { RELATIONSHIP_HEALTH_ROUTE_KIND } from '../../lib/relationshipHealthConstants'
import { RelationshipHealthBadge } from './RelationshipHealthLegacyAlert'
import { readLegacyRelationshipHealth } from './relationshipHealthDisplay'
import { CreatedByFact } from './CreatedByFact'
import { LastContactedFact } from './LastContactedFact'

const HEADER_ICON_BUTTON_CLASS = 'size-8 rounded-md'

type CompanyDetailHeaderProps = {
  data: CompanyOverview
  onTagsChange: (tags: TagSummary[]) => void
  tagsSectionControllerRef: React.RefObject<TagsSectionController | null>
  onSave: () => void
  onDelete: () => Promise<void>
  canManageCompany?: boolean
  canManageTags?: boolean
  canManageSettings?: boolean
  canSendMessage?: boolean
  canViewHistory?: boolean
  isDirty: boolean
  isSaving: boolean
  canEdit?: boolean
  actions?: React.ReactNode
  createdByUserId?: string | null
  createdByName?: string | null
  onFocusField?: (fieldName: string) => void
  onDataReload?: () => void
}

function CompanyDictionaryBadge({ value, map }: { value: string; map: CustomerDictionaryMap | undefined }) {
  const entry = map?.[value]
  const color = entry?.color ?? null
  const icon = entry?.icon ?? null
  const label = entry?.label ?? formatFallbackLabel(value)
  const colorStyle: React.CSSProperties | undefined = color
    ? { color, borderColor: color, backgroundColor: `${color}1A` }
    : undefined
  return (
    <Badge variant="outline" className="rounded-sm gap-1.5 text-xs font-medium" style={colorStyle}>
      {icon ? renderDictionaryIcon(icon, 'size-2.5') : null}
      {label}
    </Badge>
  )
}

export function CompanyDetailHeader({
  data,
  onTagsChange,
  tagsSectionControllerRef,
  onSave,
  onDelete,
  isDirty,
  isSaving,
  canEdit = true,
  canManageCompany = true,
  canManageTags = canManageCompany && canEdit,
  canManageSettings = true,
  canSendMessage = true,
  canViewHistory = true,
  actions,
  createdByUserId,
  createdByName,
  onFocusField,
  onDataReload,
}: CompanyDetailHeaderProps) {
  const t = useT()
  const queryClient = useQueryClient()
  const [manageTagsOpen, setManageTagsOpen] = React.useState(false)
  React.useEffect(() => {
    if (!canManageTags && manageTagsOpen) {
      setManageTagsOpen(false)
    }
  }, [canManageTags, manageTagsOpen])
  const company = data.company
  const profile = data.profile
  const tagDialogData = React.useMemo(() => ({
    status: company.status,
    lifecycleStage: company.lifecycleStage,
    source: company.source,
    temperature: company.temperature,
    renewalQuarter: company.renewalQuarter,
    relationshipHealth: company.relationshipHealth,
    updatedAt: company.updatedAt,
    industry: profile?.industry ?? null,
    customFields: data.customFields,
    tags: data.tags,
  }), [company, profile?.industry, data.customFields, data.tags])
  const displayName = company.displayName || t('customers.companies.detail.untitled', 'Untitled')
  const visibleCustomTags = React.useMemo(
    () => (data.tags?.filter((tag) => !['status', 'lifecycle_stage', 'source'].includes(tag.id)).slice(0, 6) ?? []),
    [data.tags],
  )
  const hiddenCustomTagsCount = Math.max(
    0,
    (data.tags?.filter((tag) => !['status', 'lifecycle_stage', 'source'].includes(tag.id)).length ?? 0) - visibleCustomTags.length,
  )

  const industryLabel = profile?.industry ?? null
  const sizeLabel = profile?.sizeBucket ?? null
  const subtitle = [industryLabel, sizeLabel ? t('customers.companies.detail.header.employees', '{count} employees', { count: sizeLabel }) : null].filter(Boolean).join(', ')

  // Primary address for header
  const primaryAddress = React.useMemo(() => {
    const addresses = (data as Record<string, unknown>).addresses as Array<{ isPrimary?: boolean; city?: string; region?: string; postalCode?: string }> | undefined
    if (!addresses || !Array.isArray(addresses)) return null
    return addresses.find((a) => a.isPrimary) ?? addresses[0] ?? null
  }, [data])

  const locationText = React.useMemo(() => {
    if (!primaryAddress) return null
    return [primaryAddress.city, primaryAddress.region, primaryAddress.postalCode].filter(Boolean).join(', ')
  }, [primaryAddress])

  // Fetch dictionary maps for colored badge rendering
  const companyOrgId = company.organizationId ?? null
  const { data: statusDict } = useCustomerDictionary('statuses', 0, companyOrgId)
  const { data: lifecycleDict } = useCustomerDictionary('lifecycle-stages', 0, companyOrgId)
  const { data: sourceDict } = useCustomerDictionary('sources', 0, companyOrgId)
  const { data: temperatureDict } = useCustomerDictionary('temperature', 0, companyOrgId)
  const { data: renewalQuarterDict } = useCustomerDictionary('renewal-quarters', 0, companyOrgId)

  return (
    <div className="rounded-lg border bg-card" data-testid="company-detail-header">
      {/* Top row: avatar + company info + account manager + actions */}
      <div className="flex flex-col gap-4 px-6 pt-6 pb-3 sm:flex-row sm:flex-wrap sm:items-start sm:gap-5">
        <CompanyDetailHeaderAvatar data={data} displayName={displayName} />

        {/* Company info. The basis keeps room for the name: actions that do not fit move to the next line. */}
        <div className="min-w-0 flex-1 sm:basis-80">
          <h1 className="truncate text-2xl font-bold text-foreground">{displayName}</h1>
          {subtitle && (
            <p className="mt-0.5 text-sm text-muted-foreground">{subtitle}</p>
          )}

          {/* Contact row */}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted-foreground">
            {company.primaryPhone && (
              <span className="inline-flex items-center gap-1.5">
                <Phone className="size-3.5" />
                <a href={`tel:${company.primaryPhone}`} className="hover:text-foreground">{company.primaryPhone}</a>
              </span>
            )}
            {company.primaryEmail && (
              <span className="inline-flex items-center gap-1.5">
                <Mail className="size-3.5" />
                <a href={`mailto:${company.primaryEmail}`} className="hover:text-foreground">{company.primaryEmail}</a>
              </span>
            )}
            {profile?.websiteUrl && (
              <a href={profile.websiteUrl.startsWith('http') ? profile.websiteUrl : `https://${profile.websiteUrl}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 hover:text-foreground">
                <Globe className="size-3.5" />
                {profile.websiteUrl}
              </a>
            )}
            {locationText && (
              <span className="inline-flex items-center gap-1.5">
                <MapPin className="size-3.5" />
                {locationText}
              </span>
            )}
          </div>

          <dl className="mt-2 flex flex-wrap gap-x-10 gap-y-3">
            <CreatedByFact createdByUserId={createdByUserId} createdByName={createdByName} />
            <LastContactedFact variant="header" value={company.lastContactedAt} />
          </dl>

          {/* Status badges + temperature + renewal quarter + inline tags */}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {company.status && (
              <CompanyDictionaryBadge value={company.status} map={statusDict?.map} />
            )}
            {company.lifecycleStage && (
              <CompanyDictionaryBadge value={company.lifecycleStage} map={lifecycleDict?.map} />
            )}
            {company.source && (
              <CompanyDictionaryBadge value={company.source} map={sourceDict?.map} />
            )}
            {company.temperature && (
              <CompanyDictionaryBadge value={company.temperature} map={temperatureDict?.map} />
            )}
            {company.renewalQuarter && (
              <CompanyDictionaryBadge value={company.renewalQuarter} map={renewalQuarterDict?.map} />
            )}
            <RelationshipHealthBadge
              native={company.relationshipHealth}
              legacy={readLegacyRelationshipHealth(data.customFields)}
              organizationId={companyOrgId}
            />
            {visibleCustomTags.map((tag) => {
              const colorStyle: React.CSSProperties | undefined = tag.color
                ? { color: tag.color, borderColor: tag.color, backgroundColor: `${tag.color}1A` }
                : undefined
              return (
                <Badge
                  key={tag.id}
                  variant="outline"
                  className="rounded-sm gap-1.5 text-xs font-medium"
                  style={colorStyle}
                >
                  {tag.label}
                </Badge>
              )
            })}
            {hiddenCustomTagsCount > 0 ? (
              <Badge variant="outline" className="rounded-sm gap-1.5 text-xs font-medium">
                +{hiddenCustomTagsCount} {t('customers.companies.detail.header.more', 'more')}
              </Badge>
            ) : null}
            {canManageTags ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-auto rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setManageTagsOpen(true)}
              >
                <Pencil className="mr-1 size-3" />
                {t('customers.companies.detail.actions.manageTags', 'Edit tags')}
              </Button>
            ) : null}
          </div>
        </div>

        {/* Right side: actions */}
        <div className="flex w-full max-w-full flex-col items-start gap-3 sm:ml-auto sm:w-auto sm:items-end">
          <div className="flex w-full flex-wrap items-center justify-start gap-2 sm:w-auto sm:justify-end">
            {actions}
            {canSendMessage ? (
              <SendObjectMessageDialog
                object={{
                  entityModule: 'customers',
                  entityType: 'company',
                  entityId: company.id,
                  previewData: {
                    title: displayName,
                    subtitle: company.primaryEmail ?? profile?.websiteUrl ?? undefined,
                  },
                }}
                viewHref={`/backend/customers/companies-v2/${company.id}`}
                buttonVariant="outline"
                buttonSize="icon"
                buttonClassName={HEADER_ICON_BUTTON_CLASS}
                buttonLabel={t('customers.companies.detail.actions.sendMessage', 'Send message')}
              />
            ) : null}
            {canViewHistory ? (
              <ObjectHistoryButton
                resourceKind="customers.company"
                resourceId={company.id}
                organizationId={company.organizationId ?? undefined}
              />
            ) : null}
            {canManageCompany && canEdit ? (
              <>
                <IconButton
                  variant="outline"
                  size="sm"
                  type="button"
                  aria-label={t('customers.companies.detail.actions.delete', 'Delete company')}
                  onClick={() => {
                    void onDelete()
                  }}
                >
                  <Trash2 className="size-4" />
                </IconButton>
                <Button
                  type="button"
                  size="sm"
                  onClick={onSave}
                  disabled={!isDirty || isSaving}
                >
                  {t('customers.companies.detail.actions.save', 'Save')}
                </Button>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {canManageTags ? (
        <CompanyTagsDialog
          open={manageTagsOpen}
          canManageSettings={canManageSettings}
          onClose={() => setManageTagsOpen(false)}
          entityId={company.id}
          companyOrganizationId={company.organizationId ?? null}
          companyData={tagDialogData}
          onSaved={() => {
            void invalidateCustomerDictionary(queryClient, 'statuses')
            void invalidateCustomerDictionary(queryClient, 'lifecycle-stages')
            void invalidateCustomerDictionary(queryClient, 'sources')
            void invalidateCustomerDictionary(queryClient, 'temperature')
            void invalidateCustomerDictionary(queryClient, 'renewal-quarters')
            void invalidateCustomerDictionary(queryClient, RELATIONSHIP_HEALTH_ROUTE_KIND)
            onDataReload?.()
          }}
        />
      ) : null}
    </div>
  )
}

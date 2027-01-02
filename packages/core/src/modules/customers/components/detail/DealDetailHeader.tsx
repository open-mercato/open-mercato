"use client"

import * as React from 'react'
import Link from 'next/link'
import { Save, Trash2, Users, Workflow } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { Button } from '@open-mercato/ui/primitives/button'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'
import { ObjectHistoryButton } from './ObjectHistoryButton'
import { useCustomerDictionary } from './hooks/useCustomerDictionary'
import { formatFallbackLabel } from './utils'
import type { DealStatusVocabulary } from '../../lib/dealStatus'
import { isTerminalPipelineOutcomeLabel } from './pipelineStageUtils'
import { formatCalendarDay } from '../../lib/displayDate'
import { StageSelectMenu, type StageSelectOption } from './StageSelectMenu'
import { CreatedByFact } from './CreatedByFact'
import { LastContactedFact } from './LastContactedFact'
import { dealValueSource, type DealLineParent } from '../dealLines/dealLineRows'

type DealAssociation = {
  id: string
  label: string
  subtitle: string | null
  kind: 'person' | 'company'
}

type DealDetailHeaderProps = {
  vocabulary?: DealStatusVocabulary
  deal: {
    id: string
    title: string
    status: string | null
    pipelineStage: string | null
    valueAmount: string | null
    valueCurrency: string | null
    valueMode?: DealLineParent['valueMode']
    calculatedValue?: DealLineParent['calculatedValue']
    expectedCloseAt: string | null
    lastContactedAt?: string | null
    createdAt: string
    closureOutcome: 'won' | 'lost' | null
    organizationId: string | null
  }
  owner?: { id: string; name: string; email: string } | null
  createdByUserId?: string | null
  createdByName?: string | null
  lastContactedUnavailable?: boolean
  onRetry?: () => void
  people: DealAssociation[]
  companies: DealAssociation[]
  pipelineName?: string | null
  /** Injected controls (e.g. the Ask AI trigger) rendered at the start of the action cluster. */
  extraActions?: React.ReactNode
  /** A second, quieter row under the action cluster, e.g. the Close deal menu. */
  secondaryActions?: React.ReactNode
  /**
   * @deprecated The built-in page moves stages from the `PipelineStepper` strip. Passed together with
   * `onStageChange`, these inputs still render a stage menu in the action cluster. Kept for at least one
   * minor release after 0.10.0; see `UPGRADE_NOTES.md`.
   */
  stageOptions?: StageSelectOption[]
  /** @deprecated See `stageOptions`. */
  currentStageId?: string | null
  /** @deprecated See `stageOptions`. */
  onStageChange?: (stageId: string) => Promise<void> | void
  /** @deprecated See `stageOptions`. */
  isStageSaving?: boolean
  canManage?: boolean
  canSendMessage?: boolean
  canViewHistory?: boolean
  canViewCompanies?: boolean
  onSave: () => void
  onDelete: () => Promise<void> | void
  isDirty: boolean
  isSaving: boolean
  actions?: React.ReactNode
}

function formatCurrency(amount: string | null, currency: string | null): string | null {
  if (!amount) return null
  const parsed = Number(amount)
  if (!Number.isFinite(parsed)) return currency ? `${amount} ${currency}` : amount
  if (!currency) return parsed.toLocaleString()
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(parsed)
  } catch {
    return `${parsed.toLocaleString()} ${currency}`
  }
}

function formatDate(value: string | null, locale: string): string | null {
  if (!value) return null
  return formatDisplayDate(value, locale)
}

type HeaderChipVariant = 'info' | 'warning' | 'success' | 'error' | 'neutral'

const headerChipDotVariantClasses: Record<HeaderChipVariant, string> = {
  info: 'bg-status-info-icon',
  warning: 'bg-status-warning-icon',
  success: 'bg-status-success-icon',
  error: 'bg-status-error-icon',
  neutral: 'bg-status-neutral-icon',
}

const HEADER_ICON_BUTTON_CLASS = 'size-8 rounded-md'

function HeaderFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm text-foreground">{children}</dd>
    </div>
  )
}

function HeaderChip({
  children,
  icon,
  variant,
}: {
  children: React.ReactNode
  icon?: React.ReactNode
  variant?: HeaderChipVariant
}) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-sm bg-muted px-2 py-1 text-xs font-medium leading-none text-muted-foreground">
      {variant ? <span className={cn('size-2 rounded-full', headerChipDotVariantClasses[variant])} /> : null}
      {icon ? <span className="text-muted-foreground">{icon}</span> : null}
      {children}
    </span>
  )
}

export function DealDetailHeader({
  vocabulary,
  deal,
  owner,
  createdByUserId,
  createdByName,
  lastContactedUnavailable,
  onRetry,
  people,
  companies,
  pipelineName,
  extraActions = null,
  secondaryActions = null,
  stageOptions = [],
  currentStageId = null,
  onStageChange,
  isStageSaving = false,
  canManage = true,
  canSendMessage = true,
  canViewHistory = true,
  canViewCompanies = true,
  onSave,
  onDelete,
  isDirty,
  isSaving,
  actions,
}: DealDetailHeaderProps) {
  const t = useT()
  const locale = useLocale()
  const amountLabel = React.useMemo(
    () => formatCurrency(deal.valueAmount, deal.valueCurrency),
    [deal.valueAmount, deal.valueCurrency],
  )
  const valueSource = dealValueSource(deal)
  const usesLines = valueSource !== null || Boolean(deal.calculatedValue)
  const createdAtLabel = React.useMemo(() => formatDate(deal.createdAt, locale), [deal.createdAt, locale])
  const expectedCloseLabel = React.useMemo(() => formatCalendarDay(deal.expectedCloseAt, locale), [deal.expectedCloseAt, locale])
  const { data: statusDictionary } = useCustomerDictionary('deal-statuses', 0, deal.organizationId ?? null)
  const statusEntry = deal.status ? statusDictionary?.map?.[deal.status] : null
  const companyLabel = React.useMemo(() => {
    const primaryCompany = companies[0]
    if (!primaryCompany) return null
    const extraCount = companies.length - 1
    return extraCount > 0 ? `${primaryCompany.label} +${extraCount}` : primaryCompany.label
  }, [companies])
  const expectedCloseOverdue = React.useMemo(() => {
    if (!deal.expectedCloseAt || deal.closureOutcome) return false
    const date = new Date(deal.expectedCloseAt)
    return !Number.isNaN(date.getTime()) && date.getTime() < Date.now()
  }, [deal.closureOutcome, deal.expectedCloseAt])
  const primaryCompany = companies[0] ?? null
  const statusLabel = statusEntry?.label ?? (deal.status ? formatFallbackLabel(deal.status) : null)
  const showStatusChip = statusLabel && (!deal.closureOutcome || !isTerminalPipelineOutcomeLabel(deal.status, vocabulary))
  const pipelineBadgeLabel = pipelineName ?? null
  const legacyStageMenu = canManage && stageOptions.length > 0 && !deal.closureOutcome && typeof onStageChange === 'function' ? (
    <StageSelectMenu
      stages={stageOptions.filter((stage) => !isTerminalPipelineOutcomeLabel(stage.label, vocabulary))}
      currentStageId={currentStageId}
      onStageChange={onStageChange}
      disabled={isDirty || isSaving}
      isSaving={isStageSaving}
      showCurrentStage
    />
  ) : null
  const messageSubtitle = React.useMemo(() => (
    [companyLabel, amountLabel].filter(Boolean).join(', ') || statusLabel || undefined
  ), [amountLabel, companyLabel, statusLabel])

  return (
    <div className="flex flex-col gap-5 xl:flex-row xl:flex-wrap xl:items-start xl:justify-between">
      {/* The basis keeps room for the title: actions that do not fit move to the next line. */}
      <div className="flex min-w-0 gap-5 xl:flex-1 xl:basis-96">
        <div className="min-w-0 space-y-3">
          <h1 className="min-w-0 truncate text-2xl font-normal leading-tight text-foreground">
            {deal.title || t('customers.deals.detail.untitled', 'Untitled deal')}
          </h1>
          <dl className="flex flex-wrap gap-x-10 gap-y-3 pt-1">
            {amountLabel ? (
              <HeaderFact label={usesLines ? t('customers.deals.lineItems.netValue') : t('customers.deals.detail.facts.value', 'Value')}>
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-xl leading-tight tabular-nums">{amountLabel}</span>
                  {valueSource ? (
                    <Badge variant={valueSource === 'override' ? 'warning' : 'muted'}>
                      {t(`customers.deals.lineItems.source.${valueSource}`)}
                    </Badge>
                  ) : null}
                </span>
              </HeaderFact>
            ) : null}
            {primaryCompany ? (
              <HeaderFact label={t('customers.deals.detail.facts.company', 'Company')}>
                {canViewCompanies ? (
                  <Link href={`/backend/customers/companies-v2/${primaryCompany.id}`} className="hover:underline">
                    {companyLabel}
                  </Link>
                ) : (
                  <span>{companyLabel}</span>
                )}
              </HeaderFact>
            ) : null}
            {owner ? (
              <HeaderFact label={t('customers.deals.detail.facts.owner', 'Owner')}>
                <span className="inline-flex items-center gap-1.5">
                  <Avatar label={owner.name} size="xs" variant="monochrome" />
                  {owner.name}
                </span>
              </HeaderFact>
            ) : null}
            <CreatedByFact
              createdByUserId={createdByUserId}
              createdByName={createdByName}
              ownerUserId={owner?.id}
              ownerName={owner?.name}
            />
            <LastContactedFact
              variant="header"
              value={deal.lastContactedAt}
              unavailable={lastContactedUnavailable}
              onRetry={onRetry}
            />
            {expectedCloseLabel ? (
              <HeaderFact label={t('customers.deals.detail.facts.expectedClose', 'Expected close')}>
                <span className={cn(expectedCloseOverdue && 'text-status-error-text')}>{expectedCloseLabel}</span>
              </HeaderFact>
            ) : null}
            {createdAtLabel ? (
              <HeaderFact label={t('customers.deals.detail.facts.createdAt', 'Created')}>
                {createdAtLabel}
              </HeaderFact>
            ) : null}
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            {showStatusChip ? (
              <HeaderChip variant="info">
                {statusLabel}
              </HeaderChip>
            ) : null}
            {pipelineBadgeLabel ? (
              <HeaderChip icon={<Workflow className="size-3.5" />}>
                {pipelineBadgeLabel}
              </HeaderChip>
            ) : null}
            {!companyLabel && people.length > 0 ? (
              <HeaderChip icon={<Users className="size-3.5" />}>
                {people[0]?.label}
              </HeaderChip>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex max-w-full flex-col items-start gap-3 xl:ml-auto xl:items-end">
        <div className="flex flex-wrap items-center gap-2 xl:justify-end">
          {extraActions}
          {actions}
          {legacyStageMenu}
          {canSendMessage ? (
            <SendObjectMessageDialog
              object={{
                entityModule: 'customers',
                entityType: 'deal',
                entityId: deal.id,
                previewData: {
                  title: deal.title || t('customers.deals.detail.untitled', 'Untitled deal'),
                  subtitle: messageSubtitle,
                },
              }}
              viewHref={`/backend/customers/deals/${deal.id}`}
              buttonVariant="outline"
              buttonSize="icon"
              buttonClassName={HEADER_ICON_BUTTON_CLASS}
              buttonLabel={t('customers.deals.detail.actions.sendMessage', 'Send message')}
            />
          ) : null}
          {canViewHistory ? (
            <ObjectHistoryButton
              resourceKind="customers.deal"
              resourceId={deal.id}
              organizationId={deal.organizationId ?? undefined}
              includeRelated
            />
          ) : null}
          {canManage ? (
            <>
              <IconButton
                variant="outline"
                size="sm"
                type="button"
                aria-label={t('customers.deals.detail.actions.delete', 'Delete')}
                className="h-8 w-8 rounded-md"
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
                className="h-8 rounded-md px-3"
              >
                <Save className="size-4" />
                {t('customers.deals.detail.actions.save', 'Save')}
              </Button>
            </>
          ) : null}
        </div>
        {secondaryActions}
      </div>
    </div>
  )
}

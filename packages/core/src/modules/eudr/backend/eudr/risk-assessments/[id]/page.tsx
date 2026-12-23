"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { resolveCountryName } from '@open-mercato/shared/lib/location/countries'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage, LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { formatDisplayDateTime, toUtcDateInputValue } from '@open-mercato/ui/primitives/date-format'
import { translateEudrCrudError } from '../../../../components/formConfig'
import { useEudrPermissions } from '../../../../components/useEudrPermissions'
import {
  RiskConclusionCriteriaWarning,
  RiskCriteriaField,
  type RiskCriteriaEntry,
  type RiskCriteriaValue,
} from '../../../../components/RiskCriteriaField'
import { MitigationActionsSection } from '../../../../components/MitigationActionsSection'
import {
  riskConclusionBadgeVariant,
  riskTierBadgeVariant,
  type CountryRiskView,
} from '../../../../components/StatementRiskSection'
import {
  EUDR_CRITERIA_ANSWERS,
  EUDR_RISK_CONCLUSIONS,
  type EudrCriteriaAnswer,
  type EudrRiskConclusion,
  type EudrRiskTier,
} from '../../../../data/validators'

type RiskAssessmentRecord = {
  id: string
  statementId: string
  statementTitle: string | null
  countryRisks: CountryRiskView[]
  overallTier: EudrRiskTier
  criteria: RiskCriteriaValue
  conclusion: EudrRiskConclusion
  isSimplified: boolean
  assessedAt: string | null
  reviewDueAt: string | null
  notes: string | null
  updatedAt: string
}

type RiskAssessmentDetailResponse = {
  items?: RiskAssessmentRecord[]
}

type RiskAssessmentFormValues = {
  id: string
  statementId: string
  criteria: RiskCriteriaValue
  conclusion: string
  assessedAt: string
  reviewDueAt: string
  notes: string
  updatedAt: string
} & Record<string, unknown>

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isCriteriaAnswer(value: unknown): value is EudrCriteriaAnswer {
  return typeof value === 'string' && EUDR_CRITERIA_ANSWERS.some((answer) => answer === value)
}

function normalizeCriteria(value: unknown): RiskCriteriaValue {
  if (!isRecord(value)) return {}
  const normalized: RiskCriteriaValue = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry) || !isCriteriaAnswer(entry.answer)) continue
    const note = optionalText(entry.note)
    const nextEntry: RiskCriteriaEntry = note ? { answer: entry.answer, note } : { answer: entry.answer }
    normalized[key] = nextEntry
  }
  return normalized
}

function getRouteId(params?: { id?: string }): string | null {
  const rawId = params?.id
  return typeof rawId === 'string' && rawId.trim().length ? rawId : null
}

function conclusionOptions(translate: ReturnType<typeof useT>) {
  return EUDR_RISK_CONCLUSIONS.map((conclusion) => ({
    value: conclusion,
    label: translate(`eudr.conclusion.${conclusion}`),
  }))
}

export default function EditEudrRiskAssessmentPage({ params }: { params?: { id?: string } }) {
  const translate = useT()
  const locale = useLocale()
  const router = useRouter()
  const { canManageStatements } = useEudrPermissions()
  const riskAssessmentId = React.useMemo(() => getRouteId(params), [params])
  const [record, setRecord] = React.useState<RiskAssessmentRecord | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [notFound, setNotFound] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    async function loadRecord() {
      if (!riskAssessmentId) {
        setNotFound(true)
        setLoading(false)
        return
      }
      setLoading(true)
      setError(null)
      setNotFound(false)
      try {
        const call = await apiCall<RiskAssessmentDetailResponse>(
          `/api/eudr/risk-assessments?id=${encodeURIComponent(riskAssessmentId)}`,
          undefined,
          { fallback: { items: [] } },
        )
        if (!call.ok) {
          if (!cancelled) setError(translate('eudr.riskAssessments.form.loadError'))
          return
        }
        const items = Array.isArray(call.result?.items) ? call.result.items : []
        if (cancelled) return
        if (items.length === 0) {
          setNotFound(true)
          setRecord(null)
          return
        }
        setRecord(items[0])
      } catch {
        if (!cancelled) setError(translate('eudr.riskAssessments.form.loadError'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    loadRecord()
    return () => {
      cancelled = true
    }
  }, [riskAssessmentId, translate])

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'statementId',
      layout: 'half',
      label: translate('eudr.riskAssessments.form.statement'),
      type: 'custom',
      readOnly: true,
      component: ({ id }) => record?.statementTitle && canManageStatements ? (
        <Link id={id} href={`/backend/eudr/statements/${record.statementId}`} className="text-sm font-medium underline underline-offset-4">
          {record.statementTitle}
        </Link>
      ) : (
        <span id={id} className="text-sm text-muted-foreground">{record?.statementTitle || translate('eudr.common.recordUnavailable')}</span>
      ),
    },
    {
      id: 'criteria',
      label: translate('eudr.riskAssessments.form.criteria'),
      type: 'custom',
      layout: 'full',
      component: ({ id, value, setValue, disabled }) => (
        <RiskCriteriaField
          id={id}
          value={value}
          disabled={disabled}
          onChange={(nextValue) => setValue(nextValue)}
        />
      ),
    },
    {
      id: 'conclusion',
      layout: 'half',
      label: translate('eudr.riskAssessments.form.conclusion'),
      type: 'select',
      required: true,
      options: conclusionOptions(translate),
    },
    {
      id: 'assessedAt',
      layout: 'half',
      label: translate('eudr.riskAssessments.form.assessedAt'),
      type: 'custom',
      readOnly: true,
      component: ({ id }) => (
        <time id={id} className="text-sm" dateTime={record?.assessedAt ?? undefined}>
          {formatDisplayDateTime(record?.assessedAt, locale) ?? translate('eudr.common.empty')}
        </time>
      ),
      description: translate('eudr.riskAssessments.form.assessedAtReadOnly'),
    },
    {
      id: 'reviewDueAt',
      layout: 'half',
      label: translate('eudr.riskAssessments.form.reviewDueAt'),
      type: 'date',
      description: translate('eudr.riskAssessments.form.reviewDueAtEditHelp'),
    },
    {
      id: 'notes',
      label: translate('eudr.riskAssessments.form.notes'),
      type: 'textarea',
    },
  ], [canManageStatements, locale, record, translate])

  const groups = React.useMemo<CrudFormGroup[]>(() => [
    {
      id: 'details',
      title: translate('eudr.riskAssessments.form.details'),
      column: 1,
      fields: [
        'statementId',
        'conclusion',
        'assessedAt',
        'reviewDueAt',
      ],
    },
    {
      id: 'criteria',
      column: 1,
      fields: [
        'criteria',
      ],
    },
    {
      id: 'criteriaWarning',
      column: 1,
      bare: true,
      component: ({ values }) => (
        <RiskConclusionCriteriaWarning conclusion={values.conclusion} criteria={values.criteria} />
      ),
    },
    {
      id: 'notes',
      column: 2,
      fields: [
        'notes',
      ],
    },
  ], [translate])

  const initialValues = React.useMemo<RiskAssessmentFormValues | null>(() => {
    if (!record) return null
    return {
      id: record.id,
      statementId: record.statementId,
      criteria: normalizeCriteria(record.criteria),
      conclusion: record.conclusion,
      assessedAt: record.assessedAt ?? '',
      reviewDueAt: toUtcDateInputValue(record.reviewDueAt) ?? '',
      notes: record.notes ?? '',
      updatedAt: record.updatedAt,
    }
  }, [record])

  if (loading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={translate('eudr.riskAssessments.form.loading')} />
        </PageBody>
      </Page>
    )
  }

  if (notFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={translate('eudr.riskAssessments.form.notFound')}
            backHref="/backend/eudr/risk-assessments"
            backLabel={translate('eudr.riskAssessments.form.backToList')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error || !record || !initialValues) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error ?? translate('eudr.riskAssessments.form.loadError')} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <CrudForm<RiskAssessmentFormValues>
          title={translate('eudr.riskAssessments.edit.title')}
          titleHeadingLevel={1}
          backHref="/backend/eudr/risk-assessments"
          cancelHref="/backend/eudr/risk-assessments"
          deleteRedirect="/backend/eudr/risk-assessments"
          submitLabel={translate('eudr.riskAssessments.form.submitUpdate')}
          fields={fields}
          groups={groups}
          initialValues={initialValues}
          onSubmit={async (values) => {
            const conclusion = optionalText(values.conclusion)
            if (!conclusion) {
              const message = translate('eudr.riskAssessments.form.conclusionRequired')
              throw createCrudFormError(message, { conclusion: message })
            }
            const criteria = normalizeCriteria(values.criteria)
            const criteriaChanged = JSON.stringify(criteria) !== JSON.stringify(initialValues.criteria)
            const reviewDueAt = optionalText(values.reviewDueAt)
            await updateCrud('eudr/risk-assessments', {
              id: record.id,
              ...(criteriaChanged ? { criteria } : {}),
              conclusion,
              ...(reviewDueAt && reviewDueAt !== initialValues.reviewDueAt ? { reviewDueAt } : {}),
              notes: optionalText(values.notes),
            }, {
              errorMessage: translate('eudr.riskAssessments.form.updateError'),
            }).catch((err) => {
              throw translateEudrCrudError(err, translate)
            })
            flash(translate('eudr.riskAssessments.form.updateSuccess'), 'success')
            router.push('/backend/eudr/risk-assessments')
          }}
          onDelete={async () => {
            await deleteCrud('eudr/risk-assessments', record.id, {
              errorMessage: translate('eudr.riskAssessments.form.deleteError'),
            }).catch((err) => {
              throw translateEudrCrudError(err, translate)
            })
          }}
        />

        <section className="space-y-3 rounded-lg border border-border bg-card p-4">
          <h2 className="text-lg font-semibold">{translate('eudr.riskAssessments.computed.title')}</h2>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">
                {translate('eudr.riskAssessments.computed.conclusionLabel')}
              </span>
              <StatusBadge variant={riskConclusionBadgeVariant(record.conclusion)} dot>
                {translate(`eudr.conclusion.${record.conclusion}`)}
              </StatusBadge>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">
                {translate('eudr.riskAssessments.computed.overallTierLabel')}
              </span>
              <StatusBadge variant={riskTierBadgeVariant(record.overallTier)}>
                {translate(`eudr.riskTier.${record.overallTier}`)}
              </StatusBadge>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">
                {translate('eudr.riskAssessments.computed.dueDiligenceLabel')}
              </span>
              <StatusBadge variant={record.isSimplified ? 'success' : 'neutral'}>
                {record.isSimplified
                  ? translate('eudr.riskAssessments.computed.simplified')
                  : translate('eudr.riskAssessments.computed.fullDueDiligence')}
              </StatusBadge>
            </div>
          </div>
          {record.countryRisks.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {record.countryRisks.map((risk) => (
                <StatusBadge key={`${risk.country}:${risk.tier}`} variant={riskTierBadgeVariant(risk.tier)}>
                  {resolveCountryName(risk.country, { locale })} ({translate(`eudr.riskTier.${risk.tier}`)})
                </StatusBadge>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{translate('eudr.riskAssessments.computed.noCountryRisks')}</p>
          )}
        </section>

        <MitigationActionsSection riskAssessmentId={record.id} />
      </PageBody>
    </Page>
  )
}
